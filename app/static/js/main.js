/* MetaScope client — shared utilities + page modules */
(function () {
  'use strict';

  const MetaScope = window.MetaScope = window.MetaScope || {};
  // The motion layer (motion.js) loads first; its first page says how to use it.
  // Without it every change is instant, so nothing here depends on it.
  const motion = MetaScope.motion = MetaScope.motion || {
    swap: (host, render) => render(), size: (el, change) => change(), show: (el, change, on, done) => { change(); if (done) done(); },
    fold: (box, open, done) => { if (box) box.hidden = !open; if (done) done(); }, number: (el, t) => { if (el) el.textContent = t; },
    bars: (el, change) => change(), flip: (el, change) => change(), leave: (el, done) => done(), stay: () => false, still: () => true,
    say: (b, t) => { if (b) b.textContent = t; }, unsay() {}, land() {}, tint() {}, refuse() {}, count() {}, wrap() {}, grow() {}, drag() {}, thumb() {}, going() {},
  };
  MetaScope.go = MetaScope.go || (url => { window.location.href = url; });

  // ---------- Cross-page filter state ----------
  // tournamentIds is a Set<number>; empty means "all tournaments".
  //
  // Two-tier persistence:
  //   1. sessionStorage — in-session working copy (cleared when the tab/
  //      browser closes). All picker changes write here so navigation within
  //      a session stays consistent without touching the long-term preference.
  //   2. localStorage — long-term preference (survives browser restarts).
  //      Written when the page is left or put away (iPhones say no more than that),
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
  // Keep the last selection for the next visit. iPhones fire no beforeunload, and
  // an app that is swiped away only ever says it was hidden.
  function _whenLeaving(save) {
    window.addEventListener('pagehide', save);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') save(); });
  }
  _whenLeaving(function () {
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
    if (MetaScope.views && MetaScope.views.back) return entry.data; // the way back shows what was there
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
  function clearApiCache() { _apiCache.clear(); _dropFirst(); }

  // ---------- Calls that left before this script was here ------------------
  // templates/_first_calls.html starts them. Each is taken over once, by its full
  // address, so an answer of another scope can never be taken; from there on it
  // fails, runs out of time, is dropped and is tried again like any other call.
  function _takeFirst(path, opts) {
    const all = window.mdFirst, call = all && all[path];
    if (!call) return null;
    delete all[path];
    if (!opts.fresh && Date.now() - call.at < 60000) return call;
    call.ctrl.abort();
    return null;
  }
  function _dropFirst() {
    const all = window.mdFirst || {};
    Object.keys(all).forEach(k => { all[k].ctrl.abort(); delete all[k]; });
  }

  // ---------- Shared by the whole visit ------------------------------------
  // Division counts, the event lists and the field summary stand on every page
  // and change only with a scrape: ask once per visit, keep as long as other
  // answers. Settings, where the data is managed, always asks, and any change
  // made through the site forgets them.
  const _SHARED = /^\/api\/(division-counts|field-summary|settings\/tournaments(-list)?)(\?|$)/;
  const _VISIT_KEY = 'mdVisit:';
  const _onSettings = () => window.location.pathname === '/settings';
  function _visitGet(path) {
    try {
      const e = JSON.parse(sessionStorage.getItem(_VISIT_KEY + path));
      if (e && Date.now() - e.ts <= _API_CACHE_TTL) return e.data;
    } catch (e) { /* private mode or a broken entry: ask */ }
    return undefined;
  }
  function _visitSet(path, data) {
    try { sessionStorage.setItem(_VISIT_KEY + path, JSON.stringify({ data, ts: Date.now() })); }
    catch (e) { /* full or private mode: ask next time */ }
  }
  function _visitForget() {
    try {
      Object.keys(sessionStorage).filter(k => k.indexOf(_VISIT_KEY) === 0).forEach(k => sessionStorage.removeItem(k));
    } catch (e) { /* private mode */ }
  }
  if (_onSettings()) _visitForget();

  // The same question asked twice at the same moment is one request. It is only
  // dropped once nobody waits for it any more.
  const _asking = new Map();
  const _aborted = () => { const e = new Error('Dropped: a newer view was asked for'); e.name = 'AbortError'; return e; };

  // One live set of calls per name: asking again drops the calls of the last ask.
  const _batches = {};
  function batch(name) {
    if (_batches[name]) _batches[name].abort();
    _batches[name] = new AbortController();
    return _batches[name].signal;
  }

  // api() only answers or throws. Whether a person hears of a failure is decided
  // by the call that fills the page, through MetaScope.loads.
  MetaScope.batch = batch;

  async function api(path, opts) {
    // The pictures of all decks stand in the page (_page_art.html): nobody asks for them again.
    if (path === '/api/archetype-images' && window.mdArt && Object.keys(window.mdArt).length) return window.mdArt;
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
    const isCacheable = !isMutate && !skipFilter && !opts.noCache && !opts.fresh;
    if (isCacheable) {
      const cached = _apiCacheGet(path);
      if (cached !== undefined) return cached;
    }
    const isShared = !isMutate && !opts.noCache && _SHARED.test(path) && !_onSettings();
    if (isShared && !opts.fresh) {
      const kept = _visitGet(path);
      if (kept !== undefined) return kept;
    }
    if (isMutate) { _visitForget(); _dropFirst(); }
    const caller = opts.signal || null;
    if (caller && caller.aborted) throw _aborted();
    if (isMutate) return _request(path, opts, headers, caller || new AbortController().signal);

    let ask = _asking.get(path);
    if (!ask) {
      const ctrl = new AbortController();
      ask = { ctrl, waiting: 0 };
      ask.answer = _request(path, opts, headers, ctrl.signal).then(data => {
        const old = loads.isKept(path); // a saved copy: asked for again as soon as the network is back
        if (isCacheable && data !== undefined && !old && !ctrl.signal.aborted) _apiCacheSet(path, data);
        if (isShared && data != null && !old && !ctrl.signal.aborted) _visitSet(path, data);
        return data;
      }).finally(() => { if (_asking.get(path) === ask) _asking.delete(path); });
      ask.answer.catch(() => {}); // every caller hears of it through its own await
      _asking.set(path, ask);
    }
    ask.waiting += 1;
    let leave;
    try {
      if (!caller) return await ask.answer;
      return await Promise.race([ask.answer, new Promise((_, no) => {
        leave = () => no(_aborted());
        caller.addEventListener('abort', leave, { once: true });
      })]);
    } finally {
      if (caller) caller.removeEventListener('abort', leave);
      ask.waiting -= 1;
      if (!ask.waiting && _asking.get(path) === ask) { _asking.delete(path); ask.ctrl.abort(); }
    }
  }

  // The request itself. Two tries on a network error or a 5xx; a 4xx is an
  // answer. A 502, 503 or 504 is not a failure yet: wait as long as it says
  // (Retry-After), up to three times, with the page still in its loading state.
  // opts.fresh: never take a copy the browser kept.
  async function _request(path, opts, headers, signal) {
    const maxAttempts = (opts.retry === false || opts.method) ? 1 : 2;
    const timeoutMs = (opts.timeoutMs != null) ? opts.timeoutMs : 30000;
    let lastErr, attempt = 1, waits = 0;
    const pause = ms => new Promise(done => {
      const t = setTimeout(done, ms);
      signal.addEventListener('abort', () => { clearTimeout(t); done(); }, { once: true });
    });
    while (true) {
      if (signal.aborted) throw _aborted();
      const one = new AbortController();
      const timer = setTimeout(() => one.abort(), timeoutMs);
      const stop = () => one.abort();
      signal.addEventListener('abort', stop, { once: true });
      const first = opts.method ? null : _takeFirst(path, opts);
      if (first) one.signal.addEventListener('abort', () => first.ctrl.abort(), { once: true });
      try {
        const fetchOpts = Object.assign({}, opts, { headers, signal: one.signal });
        // After a failure, never take a kept copy of that failure.
        if (attempt > 1 || waits || opts.fresh) fetchOpts.cache = 'reload';
        const res = await (first ? first.answer : fetch(path, fetchOpts));
        let body = null;
        try { body = await res.json(); } catch (e) { if (one.signal.aborted) throw e; }
        if (res.ok) { if (!opts.method) loads.heard(path, res); return body && body.data; }
        lastErr = new Error((body && body.error) || ('HTTP ' + res.status));
        lastErr.httpStatus = res.status;
        if (res.status < 500) throw lastErr;
        // 502 to 504: the server is busy or changing over. It says how long, or 2 s.
        const after = Math.min(10, Number(res.headers.get('Retry-After')) || 2);
        if (res.status >= 502 && res.status <= 504 && waits < 3 && !opts.method) {
          waits += 1;
          await pause(after * 1000);
          continue;
        }
      } catch (e) {
        if (signal.aborted) throw _aborted();
        if (e && e.httpStatus && e.httpStatus < 500) throw e;
        if (e && e.name === 'AbortError') {
          lastErr = new Error('No answer yet: the server may be busy.');
          lastErr.isTimeout = true;
        } else {
          lastErr = e instanceof Error ? e : new Error(String(e));
          lastErr.isNetwork = true;
        }
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
      }
      // A call that ran out of time is not started over at once.
      if (attempt >= maxAttempts || lastErr.isTimeout) throw lastErr;
      attempt += 1;
      await pause(900);
    }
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
      if (options.priority) img.fetchPriority = options.priority;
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

  // ---------- The right file for the box (mdArtUrl in _page_art.html) ----------
  // The width a card is drawn at inside a box that it covers.
  const _cardPx = el => { const b = el.getBoundingClientRect(); return Math.max(b.width, b.height * 0.717); };
  // A card that stands on the page in a larger file is not asked for again in a smaller one.
  const _filesHeld = new Map(), _FILE = /_(XS|SM|LG)\.png$/, _fileRank = u => ({ XS: 1, SM: 2, LG: 3 })[(_FILE.exec(u) || [])[1]] || 4;
  function _artFile(url, px) {
    const file = window.mdArtUrl && px ? window.mdArtUrl(url, px) : url, held = _filesHeld.get(url);
    if (held && _fileRank(held) >= _fileRank(file)) return held;
    if (url) _filesHeld.set(url, file);
    return file;
  }
  // The address the card site knows for sure, when a sized file did not come.
  const _plainFile = url => String(url || '').replace(_FILE, '.png');

  async function _resolveCardImage(hint, initialUrl, options) {
    options = options || {};
    const key = cardImageKey(hint);
    if (!key) return { state: 'unrecoverable', url: null, source: null };
    const cached = _cardImageMemory.get(key);
    if (cached && cached.url && !initialUrl) return { ...cached, file: _artFile(cached.url, options.px) };

    let contract = null;
    let primaryUrl = initialUrl || null;
    if (!primaryUrl) {
      contract = await api(_cardImageContractPath(hint, false), {
        retry: false, noCache: true, timeoutMs: options.requestTimeoutMs || 12000,
      });
      primaryUrl = contract && contract.url;
    }
    if (primaryUrl) {
      let file = _artFile(primaryUrl, options.px);
      let primary = await _probeCardImage(file, options);
      if (!primary && file !== primaryUrl) {   // no such size: the plain scan
        _filesHeld.set(primaryUrl, file = primaryUrl);
        primary = await _probeCardImage(file, options);
      }
      if (primary) {
        const result = {
          state: contract && contract.state === 'fallback-resolved'
            ? 'fallback-resolved' : 'resolved',
          url: primaryUrl,
          file,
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
    const inflightKey = key + '|' + (initialUrl || '') + '|' + ((options && options.px) || '');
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

  // Runs `run` once the element comes near the screen: a picture far down the
  // page, or in a closed line, costs nothing until somebody gets there.
  const _waiting = new WeakMap();
  let _nearWatch = null;
  function _whenNear(el, run) {
    if (!window.IntersectionObserver) return run();
    _nearWatch = _nearWatch || new IntersectionObserver(seen => seen.forEach(e => {
      const go = e.isIntersecting && _waiting.get(e.target);
      if (!go) return;
      _waiting.delete(e.target);
      _nearWatch.unobserve(e.target);
      go();
    }), { rootMargin: '600px 0px' });
    _waiting.set(el, run);
    _nearWatch.observe(el);
  }
  // A picture behind words that fills the width of a phone: 460 points do; a wide screen shows it at 640.
  const _scenePx = () => (window.matchMedia('(max-width: 640px)').matches ? 330 : 640);
  // What stands beside or under the first screen starts when the first pictures and numbers are in.
  function _afterFirst(run) {
    const go = () => setTimeout(run, 600);
    if (document.readyState === 'complete') go(); else window.addEventListener('load', go, { once: true });
  }
  // The first card a page shows goes to the front of the download queue.
  function _preferPicture(url) {
    const img = new Image();
    img.fetchPriority = 'high';
    img.src = url;
  }

  // ---------- Loading, one rule for the site -------------------------------
  // 1. Something on screen: it stays at 45% strength until the new numbers land.
  // 2. Nothing on screen: grey shapes with the final sizes (they ship in the HTML).
  // 3. After 8 s: one calm sentence, in one place, for the whole page.
  // 4. A real failure: one card with one button. Three or more failed blocks
  //    share one card under the title and go back to quiet grey shapes.
  // 5. It heals alone: only what failed is asked for again, at once when the
  //    connection returns.
  // Pages call start(key), done(key), fail(key, error, {...}).
  // What did not load: Untitled UI's empty state with one way on. It stands in the place of the part.
  const _failCard = (title, why, busy) => '<div class="state-card state-card--error empty" role="alert"><span class="feat-icon feat-icon--lg" aria-hidden="true">' + MetaScope.icon('alert') + '</span>' +
    '<div class="empty-content"><strong class="empty-title">' + escapeHtml(title) + '</strong>' + (why ? '<span class="empty-desc">' + escapeHtml(why) + '</span>' : '') + '</div>' +
    '<div class="empty-foot"><button type="button" class="btn btn-secondary btn-lg" data-retry data-does="commit"' + (busy ? ' disabled' : '') + '>' + (busy ? 'Trying' : 'Try again') + '</button></div></div>';
  const loads = MetaScope.loads = {
    SLOW_MS: 8000,
    // Seconds between tries that nobody asked for. Then the button is left.
    WAITS: [2, 4, 5, 5, 5, 10, 10, 15, 15, 30, 30, 60],
    _open: new Map(),     // key -> { slow timer, slow }
    _failed: new Map(),   // key -> { what, retry, hosts, quiet, keep, tries, busy, lost }
    _timer: null,
    _wasLost: false,

    start(key) {
      this._clear(key);
      const rec = { slow: false };
      rec.timer = setTimeout(() => { rec.slow = true; this._paintBar(); }, this.SLOW_MS);
      this._open.set(key, rec);
    },
    _clear(key) {
      const rec = this._open.get(key);
      if (rec) clearTimeout(rec.timer);
      this._open.delete(key);
    },
    // The numbers are in, or the person moved on and nobody waits any more.
    done(key) {
      this._clear(key);
      if (this._failed.delete(key)) {
        this._paintCards();
        if (!this._failed.size) this._healed();
      }
      this._paintBar();
    },
    // o.what: names the numbers ("the deck list"). o.retry: loads only this.
    // o.hosts: where the card goes. o.quiet: puts grey shapes back in the block.
    // o.keep: numbers of this same view are still on screen, so no card.
    fail(key, err, o) {
      this._clear(key);
      const was = this._failed.get(key);
      const status = err && err.httpStatus;
      const rec = Object.assign({ tries: was ? was.tries + 1 : 0 }, o, {
        lost: !!(err && err.isNetwork), slow: !!(err && err.isTimeout),
        // A 4xx will not change by asking again.
        final: status >= 400 && status < 500,
      });
      this._failed.set(key, rec);
      if (rec.lost) this._wasLost = true;
      this._paintCards();
      this._paintBar();
      this._plan();
    },
    // A new view: failures of the old one no longer matter, and nobody waits for its
    // calls. A dropped call never answers, so it is settled here: the new view may not
    // ask for this block again (it is far down the page, or was kept).
    forget(key) { this._clear(key); if (this._failed.delete(key)) this._paintCards(); this._paintBar(); },
    has(key) { return this._failed.has(key); },

    _auto() {
      return Array.from(this._failed.values()).filter(r => !r.busy && !r.final && (r.forever || r.tries < (r.slow ? 3 : this.WAITS.length)));
    },
    _plan() {
      clearTimeout(this._timer);
      this._timer = null;
      const next = this._auto();
      if (!next.length || navigator.onLine === false) return;
      const wait = Math.min.apply(null, next.map(r => this.WAITS[Math.min(r.tries, this.WAITS.length - 1)]));
      this._timer = setTimeout(() => {
        if (document.hidden) { this._sleeping = true; return; } // goes on when the tab is seen
        this._probe().then(up => { if (up) this.retry(true); else { next.forEach(r => { r.tries += 1; }); this._paintCards(); this._plan(); } });
      }, wait * 1000);
    },
    // Any answer at all means the server can be reached; what it says about
    // its own memory is not a reason to keep a person waiting.
    async _probe() {
      if (!Array.from(this._failed.values()).some(r => r.lost)) return true;
      const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), 5000);
      try { return (await fetch('/api/healthz', { signal: ctrl.signal, cache: 'no-store' })).status > 0; }
      catch (e) { return false; }
      finally { clearTimeout(t); }
    },
    // Ask again for what failed, and for nothing else.
    retry(auto) {
      clearTimeout(this._timer);
      this._timer = null;
      Array.from(this._failed.entries()).forEach(([key, r]) => {
        if (r.busy || (auto && !this._auto().includes(r))) return;
        if (!auto) r.tries = Math.min(r.tries, 0);
        r.busy = auto ? 'auto' : 'asked';
        try { r.retry(); } catch (e) { r.busy = false; console.warn('[MetaDetective] retry', key, e); }
      });
      this._paintCards();
    },
    _healed() {
      clearTimeout(this._timer);
      if (this._wasLost) { this._wasLost = false; toast('Back online', 'success'); }
    },

    _why(recs) {
      if (navigator.onLine === false) return 'You are offline. It loads by itself when the connection is back.';
      if (recs.some(r => r.final)) return '';
      if (recs.some(r => r.busy || r.tries < (r.slow ? 3 : this.WAITS.length))) {
        return recs.some(r => r.lost) ? 'No connection to the site. It keeps trying by itself.' : 'It keeps trying by itself.';
      }
      return 'It has tried for a while. Try again, or come back in a few minutes.';
    },
    _card(title, recs) {
      const why = this._why(recs), busy = recs.every(r => r.busy === 'asked');
      return _failCard(title, why, busy);
    },
    _paintCards() {
      const recs = Array.from(this._failed.values()).filter(r => !r.keep);
      const paint = (host, html) => {
        if (!host || (host._loadCard === html && host.querySelector('[data-retry]'))) return;
        host._loadCard = html;
        host.innerHTML = html;
        const b = host.querySelector('[data-retry]');
        if (b) b.addEventListener('click', () => this.retry());
      };
      let page = document.getElementById('load-card');
      const many = recs.length >= 3;
      if (many) {
        if (!page) {
          page = document.createElement('div');
          page.id = 'load-card';
          const hero = document.querySelector('main .hero') || document.querySelector('main').firstElementChild;
          hero.after(page);
        }
        paint(page, this._card('Could not load these numbers.', recs));
      } else if (page) page.remove();
      document.getElementById('main').classList.toggle('is-waiting', many);
      recs.forEach(r => {
        const hosts = (typeof r.hosts === 'function' ? r.hosts() : r.hosts || []).map(h => typeof h === 'string' ? document.querySelector(h) : h).filter(Boolean);
        if (many && r.quiet) {
          if (!r.quieted) { hosts.forEach(h => { h._loadCard = null; if (r.clear !== false) h.innerHTML = ''; }); r.quiet(); r.quieted = true; }
          return;
        }
        if (r.quieted) { r.quieted = false; if (r.card) r.card(); }
        hosts.forEach(h => paint(h, this._card('Could not load ' + r.what + '.', [r])));
      });
    },
    // The one line at the foot of the window: slow, or offline. Never both, and
    // never beside a card that already says it.
    _paintBar() {
      let bar = document.getElementById('md-status');
      const cards = Array.from(this._failed.values()).some(r => !r.keep);
      const slow = Array.from(this._open.values()).some(r => r.slow);
      const said = this._saidOfCopies();
      const off = said ? said.off : navigator.onLine === false;
      const text = said ? said.text : cards || document.body.dataset.page === 'offline' ? ''
        : off ? 'You are offline. The numbers on screen are the last ones loaded.'
          : slow ? 'Still loading. The first look at a scope can take 30 seconds.' : '';
      if (!bar && !text) return;
      if (!bar) {
        bar = document.createElement('div');
        bar.id = 'md-status';
        bar.setAttribute('role', 'status');
        document.body.appendChild(bar);
      }
      bar.classList.toggle('is-on', !!text);
      if (text && bar.textContent !== text) { bar.innerHTML = (off ? _icon('warn') : '<span class="ds-spin" aria-hidden="true"></span>') + '<span>' + escapeHtml(text) + '</span>'; }
      if (text) bar.classList.toggle('is-off', off);
    },

    // ---- Saved copies: what the worker (sw.js) gave because the network failed
    // or took over 8 seconds. One line says when they were saved. When the network
    // is back the page asks again for what it shows, so no old number stays.
    _copies: new Map(),   // address -> { at, lost, late }
    _asked: null,         // the paths asked since the network came back
    view: null,           // loads the numbers of this page again (initDivisionTabs)
    isKept(path) { return this._copies.has(path); },
    savedAt() { return this._copies.size ? Math.min.apply(null, Array.from(this._copies.values()).map(c => c.at)) : 0; },
    when(at) {
      const d = new Date(at), time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
      return d.toDateString() === new Date().toDateString() ? time : d.getDate() + ' ' + d.toLocaleDateString('en-US', { month: 'short' }) + ' ' + d.getFullYear() + ', ' + time;
    },
    // Every good answer comes by here: from the network, or a copy.
    heard(path, res) {
      const at = Number(res.headers && res.headers.get('X-MD-Saved')) || 0, name = path.split('?')[0];
      if (this._asked) this._asked.add(name);
      if (at && name !== '/api/archetype-images') this._copy(path, at, res.headers.get('X-MD-Why') === 'lost'); // pictures have no time
      else if (this._copies.delete(path)) this._paintBar();
    },
    _copy(path, at, lost) {
      this._copies.set(path, { at, lost, late: false });
      if (lost) this.whenBack(() => this._again());
      else {
        clearTimeout(this._slowEnd);
        this._slowEnd = setTimeout(() => { if (this._copies.size && !this.has('network')) this._again(); }, 60000);
      }
      this._paintBar();
    },
    // The worker tells how a slow call ended: its answer is in, or it was lost.
    _ended(path, md) {
      const c = this._copies.get(path);
      if (!c) return;
      if (md === 'lost') { this._copy(path, c.at, true); return; }
      c.late = true;
      if (Array.from(this._copies.values()).every(x => x.late)) this._again();
    },
    // Runs once the site can be reached. It never stops looking.
    whenBack(run) {
      if (this.has('network')) return;
      const look = async () => {
        if (await this._probe()) { this._wasLost = true; this.done('network'); run(); } else wait();
      };
      const wait = () => this.fail('network', { isNetwork: true }, { keep: true, forever: true, retry: look });
      wait();
    },
    // Families or Versions pressed without a connection: `run` opens it later. It
    // looks first, so a connection that only blinks changes nothing.
    opensLater(key, mode, err, run) {
      this.fail(key, err, { keep: true, forever: true, say: 'No connection. ' + (mode === 'family' ? 'Families' : 'Versions') + ' opens when it is back.',
        retry: async () => {
          const up = await this._probe();
          if (!this.has(key)) return;   // another press since
          if (up) run(); else this.opensLater(key, mode, err, run);
        } });
    },
    async _again() {
      // Somebody reads in a popup: its page changes when they close it.
      this._held = document.body.classList.contains('layer-open');
      this._paintBar();
      if (this._held) { clearTimeout(this._heldTimer); this._heldTimer = setTimeout(() => this._again(), 1000); return; }
      if (!this._copies.size) return;
      const names = new Set(Array.from(this._copies.keys()).filter(p => p[0] === '/').map(p => p.split('?')[0]));
      this._copies.clear();
      this._paintBar();
      clearApiCache();
      if (!names.size) return;
      const asked = this._asked = new Set();
      if (this.view) { populateDivisionCounts(); refreshMeasuredLines(); this.view(); }
      for (let i = 0; i < 90; i++) {
        await _sleep(500);
        if (this._asked !== asked || this._copies.size) return;   // lost again: that round ends it
        if (!_asking.size && i > 1) break;
      }
      this._asked = null;
      // Something on screen that this page does not ask for twice: load the page.
      if (Array.from(names).some(n => !asked.has(n))) this._reload();
    },
    _reload() {
      const el = document.activeElement;
      if (document.body.classList.contains('layer-open') || (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) { setTimeout(() => this._reload(), 2000); return; }
      try {
        if (Date.now() - Number(sessionStorage.getItem('mdAgain') || 0) < 60000) return;
        sessionStorage.setItem('mdAgain', String(Date.now()));
      } catch (e) { return; }
      window.location.reload();
    },
    // The words for the line. A press that has to wait (`say`) comes first.
    _saidOfCopies() {
      const say = Array.from(this._failed.values()).map(r => r.say).filter(Boolean)[0];
      const at = this.savedAt(), saved = at ? 'Saved ' + this.when(at) + '.' : '';
      if (say) return { off: true, text: say + (saved ? ' ' + saved : '') };
      if (!at) return null;
      if (this._held) return { off: false, text: 'Back online. ' + saved + ' New numbers load when you close this.' };
      const lost = Array.from(this._copies.values()).some(c => c.lost);
      return { off: lost, text: (lost ? 'No connection. ' : 'Still loading. ') + saved };
    },
  };
  document.addEventListener('md:scope', () => {
    // Copies of the scope before are off the screen; the page itself may still be one.
    Array.from(loads._copies.keys()).forEach(k => { if (k[0] === '/') loads._copies.delete(k); });
    loads._paintBar();
  });
  if (navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('message', e => { if (e.data && e.data.md) loads._ended(e.data.path, e.data.md); });
    const note = document.querySelector('meta[name="md-saved"]');
    if (note) { const [at, why] = note.content.split(' '); setTimeout(() => loads._copy(':page', Number(at), why === 'lost'), 0); } // once this file has run
    // The worker comes in when the page has its numbers and has been still for a moment.
    if (document.body.dataset.offline) window.addEventListener('load', () => {
      const first = !navigator.serviceWorker.controller;
      const bring = () => {
        if (loads._open.size || _asking.size) { setTimeout(bring, 1000); return; }
        (window.requestIdleCallback || (f => setTimeout(f, 200)))(() => {
          navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).then(() => navigator.serviceWorker.ready).then(reg => {
            if (first && reg.active) reg.active.postMessage({ md: 'seed', page: location.pathname + location.search,
              seen: performance.getEntriesByType('resource').map(r => r.name).filter(n => n.startsWith(location.origin + '/')) });
          }).catch(() => { /* private mode, or no connection: the next page tries */ });
        });
      };
      setTimeout(bring, 1500);
    });
  }
  window.addEventListener('online', () => {
    loads._failed.forEach(r => { r.tries = 0; });
    loads._paintBar();
    if (loads._failed.size) loads.retry(true);
  });
  window.addEventListener('offline', () => { loads._wasLost = loads._failed.size > 0; loads._paintCards(); loads._paintBar(); });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && loads._sleeping) { loads._sleeping = false; loads.retry(true); }
  });

  // "Juniors" or "all divisions", for sentences about numbers that did not load.
  const _scopeWord = () => ({ masters: 'Masters', seniors: 'Seniors', juniors: 'Juniors' })[getDivision()] || 'all divisions';

  // Global safety net: log unhandled promise rejections that slip through
  // catch blocks, and suppress spurious AbortError console noise.
  window.addEventListener('unhandledrejection', function (e) {
    if (e.reason && e.reason.name === 'AbortError') { e.preventDefault(); return; }
    console.warn('[MetaDetective] Unhandled rejection:', e.reason);
  });

  // ---------- Toast ----------

  // Icons of the shared parts: one line, 24 grid, 2 px.
  const _ICON = {
    x: '<path d="M6 6l12 12M18 6L6 18"/>', back: '<path d="M15 5l-7 7 7 7"/>',
    success: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.7 2.7L16 9.6"/>',
    error: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5M12 16.2v.1"/>',
    warn: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17v.1"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.8v.1"/>',
  };
  const _icon = n => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + _ICON[n] + '</svg>';
  function _toastEl(message, type, busy) {
    const el = document.createElement('div');
    el.className = 'toast ' + (type || '');
    if (type === 'error') el.setAttribute('role', 'alert');
    el.innerHTML = (busy ? '<span class="ds-spin" aria-hidden="true"></span>' : _icon(_ICON[type] ? type : 'info')) + '<span class="toast-msg"></span>';
    el.lastChild.textContent = message;
    return el;
  }
  // One message at a time: a new one takes the place of the last. A failure stays
  // longer, and none leaves while the mouse is on it. Progress stays until told.
  function toast(message, type) {
    const host = document.getElementById('toast-host');
    if (!host) return;
    host.querySelectorAll('.toast[data-brief]').forEach(t => t.remove());
    const el = _toastEl(message, type);
    el.dataset.brief = '1';
    host.appendChild(el);
    let t = 0;
    const wait = ms => { t = setTimeout(() => { el.classList.add('is-leaving'); setTimeout(() => el.remove(), 200); }, ms); };
    el.addEventListener('pointerenter', () => clearTimeout(t));
    el.addEventListener('pointerleave', () => wait(1500));
    wait(type === 'error' ? 6000 : 3500);
  }

  // A popup opens: the message leaves first. The popup would send it from the foot to the
  // head of the screen, over the title. Progress stays.
  function hushToasts() {
    document.querySelectorAll('#toast-host .toast[data-brief]').forEach(t => {
      const r = t.getBoundingClientRect();
      Object.assign(t.style, { position: 'fixed', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', pointerEvents: 'none' });
      t.classList.add('is-leaving');
      setTimeout(() => t.remove(), 200);
    });
  }

  // The one question of the site: a small dialog, a sheet on a phone. Resolves true
  // or false; X, Escape, Back and the dark area mean no.
  // o: { title, text, yes, no, danger, id }
  MetaScope.ask = function (o, opener) {
    const id = o.id || 'ask-sheet';
    let el = document.getElementById(id);
    if (!el) {
      el = document.createElement('div');
      el.id = id; el.className = 'sheet sheet--dialog'; el.hidden = true; el.dataset.scope = 'none';
      el.setAttribute('role', 'alertdialog'); el.setAttribute('aria-modal', 'true');
      el.setAttribute('aria-labelledby', id + '-title'); el.setAttribute('aria-describedby', id + '-text');
      el.innerHTML = '<div class="sheet-head"><h2 class="sheet-title" id="' + id + '-title" tabindex="-1"></h2><button class="sheet-close" type="button" aria-label="Close"></button></div>' +
        '<div class="sheet-body"><p class="sheet-lead" id="' + id + '-text"></p></div>' +
        '<div class="sheet-footer"><div class="acts acts--2" role="group"><button class="btn btn-secondary btn-xl" type="button" data-does="close" data-answer="no"></button><button class="btn btn-primary btn-xl" type="button" data-does="commit" data-answer="yes"></button></div></div>';
      document.body.appendChild(el);
    }
    const no = el.querySelector('[data-answer="no"]'), yes = el.querySelector('[data-answer="yes"]');
    el.querySelector('.sheet-title').textContent = o.title;
    el.querySelector('.sheet-lead').textContent = o.text || '';
    no.textContent = o.no || 'Cancel'; yes.textContent = o.yes || 'Yes';
    yes.className = 'btn btn-xl ' + (o.danger ? 'btn-danger btn-secondary' : 'btn-primary');
    return new Promise(done => {
      const under = !!MetaScope.sheet._open;
      const end = v => { watch.disconnect(); el.onclick = null; done(v); };
      const watch = new MutationObserver(() => { if (!el.classList.contains('is-open')) end(false); });
      el.onclick = e => {
        const b = e.target.closest('[data-answer]');
        if (!b) return;
        const v = b.dataset.answer === 'yes';
        watch.disconnect(); el.onclick = null;
        // Back to the sheet this one was opened from, then answer.
        if (under) { window.addEventListener('popstate', () => setTimeout(() => done(v), 0), { once: true }); MetaScope.sheet.back(); }
        else { MetaScope.sheet.close(); done(v); }
      };
      MetaScope.sheet.open(id, opener || document.activeElement);
      if (o.danger) no.focus({ preventScroll: true });
      watch.observe(el, { attributes: true, attributeFilter: ['class'] });
    });
  };
  // ---- Copy a list, everywhere (study/copy.json: copy.done, copy.fail, "Copy the list yourself").
  // The button says Copied for two seconds, the toast says how many cards. Where the clipboard is
  // closed the text stands selected in a sheet, so it can still be copied by hand.
  MetaScope.copySheet = {
    open(text, opener, words) {
      let el = document.getElementById('copy-sheet');
      if (!el) {
        el = document.createElement('div');
        el.id = 'copy-sheet'; el.className = 'sheet sheet--dialog'; el.hidden = true; el.dataset.scope = 'none';
        el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-labelledby', 'copy-sheet-title');
        el.innerHTML = '<div class="sheet-head"><h2 class="sheet-title" id="copy-sheet-title" tabindex="-1">Copy the list yourself</h2><button class="sheet-close" type="button" aria-label="Close"></button></div>' +
          '<div class="sheet-body"><p class="sheet-lead t-body">This browser keeps the clipboard closed. The text is selected: press and hold it, then Copy.</p>' +
          '<textarea class="input textarea copy-sheet-text" id="copy-sheet-text" readonly rows="12" aria-label="The list, in TCG Live format" spellcheck="false"></textarea></div>' +
          '<div class="sheet-footer"><button class="btn btn-primary btn-xl btn-block" type="button" id="copy-sheet-again" data-does="copy">Copy list</button></div>';
        document.body.appendChild(el);
        el.querySelector('#copy-sheet-again').addEventListener('click', e => {
          const box = el.querySelector('#copy-sheet-text'); box.focus(); box.select();
          let ok = false; try { ok = document.execCommand('copy'); } catch (x) { ok = false; }
          if (ok) { motion.say(e.currentTarget, 'Copied'); toast('Copied', 'success'); } else motion.refuse(e.currentTarget);
        });
      }
      const box = el.querySelector('#copy-sheet-text'), w = words || {};
      box.value = text; box.rows = w.title ? 3 : 12;
      el.querySelector('.sheet-title').textContent = w.title || 'Copy the list yourself';
      box.setAttribute('aria-label', w.label || 'The list, in TCG Live format');
      el.querySelector('#copy-sheet-again').textContent = w.again || 'Copy list';
      MetaScope.sheet.open('copy-sheet', opener || document.activeElement);
      setTimeout(() => { box.focus({ preventScroll: true }); box.select(); }, 60);
    },
  };
  // text: the list in TCG Live format, exactly as it is copied. n: how many cards it holds. said: the word on the button, when not "Copied".
  MetaScope.copyList = async function (text, n, btn, said) {
    try { await navigator.clipboard.writeText(text); }
    catch (e) { toast('Could not copy. Copy it from here.', 'error'); MetaScope.copySheet.open(text, btn); return false; }
    if (btn) motion.say(btn, said || 'Copied');
    if (n != null) toast(n >= 60 ? 'Copied ' + n + ' cards' : 'Copied ' + n + ' of 60 cards', 'success');
    return true;
  };
  function confirmToast(message, onConfirm, onCancel, o) {
    MetaScope.ask(Object.assign({ title: 'Refresh the numbers?', text: message, yes: 'Refresh' }, o)).then(v => { if (v) onConfirm(); else if (onCancel) onCancel(); });
  }

  // Progress that can be updated or dismissed.
  function progressToast(message) {
    const host = document.getElementById('toast-host');
    if (!host) return { update() {}, dismiss() {} };
    const el = _toastEl(message, '', true);
    host.appendChild(el);
    return {
      update(msg) { el.lastChild.textContent = msg; },
      dismiss() { el.classList.add('is-leaving'); setTimeout(() => el.remove(), 200); },
    };
  }

  // ---------- Tip: what an "i" says. One box, always inside the window. Mouse, focus or tap; Escape closes it ----------
  (function () {
    if (!document.addEventListener) return;
    let box = null, at = null, wait = 0;
    const of = e => (e.target && e.target.closest ? e.target.closest('.info-tip[data-tip]') : null);
    const hide = () => {
      clearTimeout(wait);
      if (!at) return;
      at.removeAttribute('aria-describedby'); at.removeAttribute('aria-expanded'); at = null;
      motion.leave(box, () => { box.hidden = true; }, { dir: 'fade' });
    };
    const show = b => {
      clearTimeout(wait);
      if (at === b) return;
      if (at) hide();
      if (!box) { box = document.createElement('div'); box.id = 'md-tip'; box.className = 'ds-tip'; box.setAttribute('role', 'tooltip'); document.body.appendChild(box); }
      motion.stay(box);
      at = b; box.textContent = b.dataset.tip; box.hidden = false;
      b.setAttribute('aria-describedby', 'md-tip'); b.setAttribute('aria-expanded', 'true');
      const r = b.getBoundingClientRect(), w = box.offsetWidth, h = box.offsetHeight, W = document.documentElement.clientWidth;
      const up = r.bottom + 8 + h > window.innerHeight - 8;
      box.style.left = Math.round(Math.max(8, Math.min(W - w - 8, r.left + r.width / 2 - w / 2))) + 'px';
      box.style.top = Math.round(up ? r.top - 8 - h : r.bottom + 8) + 'px';
    };
    document.addEventListener('pointerover', e => { const b = of(e); if (b && e.pointerType === 'mouse') { clearTimeout(wait); wait = setTimeout(() => show(b), 120); } });
    document.addEventListener('pointerout', e => { if (of(e) && e.pointerType === 'mouse' && document.activeElement !== of(e)) hide(); });
    document.addEventListener('focusin', e => { const b = of(e); if (b) show(b); else hide(); });
    document.addEventListener('focusout', e => { if (of(e)) hide(); });
    document.addEventListener('click', e => { const b = of(e); if (b) show(b); else hide(); }, true); // Safari gives a pressed button no focus
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && at) { hide(); e.stopPropagation(); } }, true);
    window.addEventListener && window.addEventListener('scroll', hide, { passive: true, capture: true });
  })();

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
      if (q && _VALID_DAYS.has(q) && document.getElementById('day-tabs')) { _saveDay(q); return q; } // kept, so the next page can say it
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

  // Keep the last division for the next visit.
  _whenLeaving(function () {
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
    if (MetaScope.views.address()) return; // the page writes its own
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
    const signal = batch('measured');
    const hasChip = !!document.getElementById('tm-label');
    if (!els.length && !hasChip) return;
    const gen = ++_measuredGen;
    if (hasChip && !MetaScope.state.last6w && !MetaScope.state.tournamentIds.size) {
      // Current Meta: the chip and sheet say how many events have lists, like the line.
      const st = MetaScope.state;
      const total = _scopeEventCount();
      api('/api/field-summary?division=' + getDivision() + '&merge=family', { signal }).then(d => {
        if (gen !== _measuredGen || !d) return;
        st.listed = { total, events: d.events };
        document.dispatchEvent(new CustomEvent('md:listed'));
      }).catch(() => {});
    }
    let lost = null;
    await Promise.all(Array.from(els).map(async el => {
      const div = el.dataset.measuredDivision || getDivision();
      const scope = [div, getDay(), MetaScope.state.last6w, Array.from(MetaScope.state.tournamentIds)].join('|');
      if (el.textContent.trim() && el._scope !== scope) MetaScope.ui.stale(el, true);
      try {
        const d = await api('/api/field-summary?division=' + div + '&merge=family', { signal });
        if (gen !== _measuredGen || !d) return;
        if (el._scope !== scope) MetaScope.ui.land(el);
        el._scope = scope;
        const n = v => Number(v || 0).toLocaleString('en-US');
        MetaScope.state.unpublished = (d.coverage && d.coverage.missing_events) || [];
        MetaScope.state.coverage = d.coverage || null;
        const all = Math.max(_scopeEventCount(), d.events);
        // The chosen day counts only where the page offers the day filter; elsewhere the scope bar says so.
        const dayOn = d.day && document.getElementById('day-tabs');
        let t = 'Measured from ' + n(d.events) + (all > d.events ? ' of ' + n(all) : '') + (all === 1 ? ' event' : ' events') +
          ' \u00b7 ' + (dayOn ? n(d.day_players) + ' Day ' + d.day : n(d.total_players)) + ' players \u00b7 ' + d.cut_rule + ' cut';
        if (d.thin) t += ' \u00b7 thin sample';
        const none = !Number(d.total_players);
        if (none) t = 'No lists yet';
        const missing = MetaScope.state.unpublished.map(e => e.city || e.name);
        el.title = missing.length ? 'Left out until lists are published: ' + missing.join(', ') : '';
        document.dispatchEvent(new CustomEvent('md:coverage'));
        el.textContent = t;
        el.classList.toggle('is-thin', !!d.thin && !none);
      } catch (e) {
        if (gen !== _measuredGen) return;
        // Same view, older check: the line still holds. Another view: say so.
        if (el._scope !== scope) { el.textContent = 'Event and player counts did not load.'; el._scope = null; }
        MetaScope.ui.stale(el, false);
        lost = e;
      }
    }));
    if (gen !== _measuredGen) return;
    if (lost) MetaScope.loads.fail('measured', lost, { keep: true, retry: refreshMeasuredLines });
    else MetaScope.loads.done('measured');
  }
  MetaScope.refreshMeasuredLines = refreshMeasuredLines;

  // `again`: loads the same view once more, when a change of scope does more than that.
  async function initDivisionTabs(onChange, again) {
    if (again || onChange) MetaScope.loads.view = again || (() => onChange(getDivision()));
    const current = getDivision();
    // Seed sessionStorage with the resolved division (covers the case where
    // only localStorage had the value and the user never clicks a tab before
    // the page is left; pagehide will still flush the right value).
    _saveDivisionSession(current);
    // Select only by [data-division] attribute — day pills have [data-day]
    // and are never returned by this selector, regardless of shared CSS classes.
    document.querySelectorAll('[data-division]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.division === current);
      btn.setAttribute('aria-pressed', String(btn.dataset.division === current));
      // Guard against duplicate listeners when init() is called more than once
      // (e.g. navigating away and back without a full page reload).
      if (btn.dataset.divBound) return;
      btn.dataset.divBound = '1';
      btn.addEventListener('click', () => {
        document.querySelectorAll('[data-division]').forEach(b => { b.classList.toggle('active', b === btn); b.setAttribute('aria-pressed', String(b === btn)); });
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
      els.forEach(el => { if (el.textContent) MetaScope.ui.stale(el, true); });
      const counts = await api('/api/division-counts', { signal: batch('counts') });
      els.forEach(el => {
        const k = el.dataset.divCount;
        const n = counts[k];
        const known = typeof n === 'number';
        el.textContent = known ? '(' + n.toLocaleString('en-US') + ')' : '';
        const tab = el.closest('[data-division]');
        if (tab) tab.title = known ? n.toLocaleString('en-US') + ' players entered, with and without a published list' : '';
        MetaScope.ui.stale(el, false);
      });
      MetaScope.loads.done('counts');
    } catch (e) {
      // The tabs work without counts, but never with those of another event.
      if (e && e.name === 'AbortError') return;
      els.forEach(el => { el.textContent = ''; MetaScope.ui.stale(el, false); });
      MetaScope.loads.fail('counts', e, { keep: true, retry: populateDivisionCounts });
    }
  }

  // No event list (it is never saved for offline): the address and what the last
  // list said still name the scope, so saved numbers never stand under a wrong name.
  const _LAST6W_KEY = 'mdLast6wIds';
  function _scopeWithoutList() {
    const st = MetaScope.state, url = _getTournamentFromUrl();
    if (st.events) return;
    if (typeof url === 'number' || url === null) { st.tournamentIds.clear(); st.last6w = false; if (url) st.tournamentIds.add(url); }
    if (url !== 'last6w' && !(st.last6w && url === undefined)) return;
    let ids = [];
    try { ids = JSON.parse(localStorage.getItem(_LAST6W_KEY)) || []; } catch (e) { /* private mode */ }
    if (ids.length) { st.tournamentIds.clear(); st.last6w = true; st.last6wIds = ids; }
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
    try { list = await api('/api/settings/tournaments-list', { timeoutMs: 12000 }); }
    catch (e) {
      _scopeWithoutList();
      // The page goes on without the list; the picker comes when it can.
      MetaScope.loads.fail('events', e, { keep: true, retry: () => initTournamentMulti(onChange).then(() => {
        if (MetaScope.loads.has('events')) return;
        populateDivisionCounts(); refreshMeasuredLines(); if (onChange) onChange();
      }) });
      return;
    }
    MetaScope.loads.done('events');
    list = list || [];
    MetaScope.state.events = list;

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
    try { localStorage.setItem(_LAST6W_KEY, JSON.stringify(MetaScope.state.last6wIds)); } catch (e) { /* private mode */ }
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
      paintLabel();
      try { sessionStorage.setItem('mdScopeLabel', JSON.stringify([scopeUrlValue(), labelEl.textContent])); } catch (e) { /* ignore */ }
    }
    function paintLabel() {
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
    let dayForm = null; // made once: making it is the slow part
    const shortDate = v => {
      const d = new Date(String(v).slice(0, 10) + 'T00:00:00Z');
      if (isNaN(d)) return String(v);
      dayForm = dayForm || new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
      return dayForm.format(d).replace('Sept', 'Sep');
    };

    function renderOptions() {
      const sel = getSelectedId();
      const l6 = MetaScope.state.last6w;
      const l6n = MetaScope.state.last6wIds.length;
      const isAll = sel === null && !l6;
      const opt = (id, name, on, after, note, cls) => '<div class="tm-opt' + (on ? ' selected' : '') + cls + '" data-tid="' + id + '" role="option" tabindex="-1" aria-selected="' + !!on + '">' +
        '<span class="opt-main"><span class="opt-name tm-opt-name">' + escapeHtml(name) + '</span><span class="opt-note">' + note + after + '</span></span></div>';
      const rows = [
        opt('all', 'Current Meta', isAll, '', '<span class="tm-opt-date tm-opt-all-count">' + currentMeta.length + ' tournament' + (currentMeta.length !== 1 ? 's' : '') +
          (currentListed() < currentMeta.length ? ', ' + currentListed() + ' with lists' : ' combined') + '</span>', ' tm-opt-all'),
        opt('last6w', 'Last 6 weeks', l6, '', '<span class="tm-opt-date tm-opt-all-count">' + l6n + ' tournament' + (l6n !== 1 ? 's' : '') + ' combined</span>', ' tm-opt-last6w is-recent'),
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
      }).forEach((season, i) => {
        rows.push('<div class="opt-group tm-opts-season"><span>' + escapeHtml(season) + '</span>' + (i ? '' : '<span class="recent-key"><i aria-hidden="true"></i>In the last 6 weeks</span>') + '</div>');
        grouped[season].forEach(t => {
          const note = MetaScope.ui.eventNote(t);
          rows.push(opt(t.id, t.name, t.id === sel, note.recent ? '<span class="sr-only">, in the last 6 weeks</span>' : '',
            (t.date ? '<span class="tm-opt-date">' + escapeHtml(shortDate(t.date)) + '</span>' : '') +
            (note.text ? '<span class="tm-opt-note">' + (t.date ? ' \u00b7 ' : '') + escapeHtml(note.text) + '</span>' : ''), note.cls));
        });
      });
      optsHost.innerHTML = rows.join('');
    }
    // The closed picker is filled a moment later, once for all that changed, so the
    // first numbers go before it. Whoever reads its rows calls eventsNow() first.
    let due = 0;
    const optionsNow = () => { clearTimeout(due); due = 0; renderOptions(); };
    const optionsSoon = () => { if (!due) due = setTimeout(optionsNow, 250); };
    MetaScope.eventsNow = () => { if (due) optionsNow(); };

    optionsSoon();
    renderLabel();

    const shut = () => {
      if (trigger.getAttribute('aria-expanded') !== 'true') return;
      trigger.setAttribute('aria-expanded', 'false');
      motion.leave(popover, () => { popover.hidden = true; }, { dir: 'fade' });
    };
    if (!trigger.dataset.bound) {
      trigger.dataset.bound = '1';
      document.addEventListener('md:listed', () => { renderLabel(); optionsSoon(); });
      document.addEventListener('md:scope', optionsSoon); // the notes are per division
      trigger.addEventListener('click', (e) => {
        e.stopPropagation();
        if (trigger.getAttribute('aria-expanded') === 'true') { shut(); return; }
        MetaScope.eventsNow();
        motion.stay(popover);
        popover.hidden = false;
        trigger.setAttribute('aria-expanded', 'true');
        if (e.detail === 0) {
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
        else if (e.key === 'Escape') { shut(); trigger.focus(); }
      });
      document.addEventListener('click', (e) => {
        if (!wrap.contains(e.target)) shut();
      });
      // Focus that moves on takes the menu with it.
      wrap.addEventListener('focusout', (e) => { if (e.relatedTarget && !wrap.contains(e.relatedTarget)) shut(); });
      document.addEventListener('keydown', (e) => {
        // Tab too: Safari does not give the pressed button the focus, so no focusout comes.
        if (e.key === 'Escape' || e.key === 'Tab') shut();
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
      optionsNow();
      renderLabel();
      populateDivisionCounts();
      shut();
      refreshMeasuredLines();
      if (onChange) onChange();
    };
  }
  MetaScope.initTournamentMulti = initTournamentMulti;

  // The label of the scope a person already chose, before the list is here.
  (function () {
    try {
      const st = MetaScope.state, url = _getTournamentFromUrl();
      const now = url !== undefined ? url : st.last6w ? 'last6w' : st.tournamentIds.size === 1 ? Array.from(st.tournamentIds)[0] : null;
      const kept = JSON.parse(sessionStorage.getItem('mdScopeLabel') || 'null');
      const el = document.getElementById('tm-label');
      if (el && now === 'last6w') el.textContent = 'Last 6 weeks';
      else if (el && kept && kept[0] === now) el.textContent = kept[1];
      else if (el && now) el.textContent = 'Chosen event';
    } catch (e) { /* the default label stands */ }
  })();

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
    const DIV_LABEL = { all: 'All divisions', masters: 'Masters', seniors: 'Seniors', juniors: 'Juniors' };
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
      if (supportsDay && getDay() !== 'all') parts.push(DAY_LABEL[getDay()]);   // all days goes without saying
      chipText.textContent = parts.join(' \u00b7 ');
      // A day picked on the dashboard changes nothing here: say it, and say where it holds.
      const day = supportsDay || getDay() === 'all' ? '' : 'All days here. ' + DAY_LABEL[getDay()] + ' is for the dashboard.';
      document.querySelectorAll('.scope-day-note').forEach(n => { n.textContent = day; n.hidden = !day; });
    }
    // What each event holds for the division picked in this sheet.
    function paintNotes() {
      const events = MetaScope.state.events || [];
      tournaments.querySelectorAll('[data-scope-tid]').forEach(b => {
        const t = events.find(e => String(e.id) === b.dataset.scopeTid), sm = b.querySelector('small');
        if (!t || !sm) return;
        const note = MetaScope.ui.eventNote(t, draft.division);
        if (!sm.dataset.date) sm.dataset.date = sm.textContent;
        sm.textContent = [sm.dataset.date, note.text].filter(Boolean).join(' \u00b7 ');
        if (note.recent) sm.insertAdjacentHTML('beforeend', '<span class="sr-only">, in the last 6 weeks</span>');
        b.classList.toggle('has-no-lists', /has-no-lists/.test(note.cls));
        b.classList.toggle('is-recent', note.recent);
      });
    }
    function paintDraft() {
      paintNotes();
      const mark = (sel, key, now) => sheet.querySelectorAll(sel).forEach(b => {
        const on = b.dataset[key] === now;
        b.classList.toggle('selected', on);
        if (b.classList.contains('seg-btn')) b.classList.toggle('is-active', on);
        b.setAttribute('aria-pressed', String(on));
      });
      mark('[data-scope-tid]', 'scopeTid', draft.tid);
      mark('[data-scope-division]', 'scopeDivision', draft.division);
      mark('[data-scope-day]', 'scopeDay', draft.day);
    }
    function buildTournaments() {
      tournaments.textContent = '';
      if (MetaScope.eventsNow) MetaScope.eventsNow();
      const src = document.getElementById('tm-options');
      if (!src) return;
      Array.from(src.children).forEach(node => {
        if (node.classList.contains('tm-opts-season')) {
          tournaments.appendChild(node.cloneNode(true));
        } else if (node.dataset && node.dataset.tid) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'scope-opt' + (node.classList.contains('is-recent') ? ' is-recent' : '');
          b.dataset.scopeTid = node.dataset.tid;
          const name = node.querySelector('.tm-opt-name'), date = node.querySelector('.tm-opt-date');
          b.innerHTML = '<span class="opt-main"><span class="opt-name">' + escapeHtml(name ? name.textContent : '') + '</span>' +
            (date ? '<small class="opt-note">' + escapeHtml(date.textContent) + '</small>' : '') + '</span>';
          tournaments.appendChild(b);
        }
      });
    }
    function open() {
      draft = { tid: currentTid(), division: getDivision(), day: getDay() };
      buildTournaments();
      paintDraft();
      motion.stay(sheet); motion.stay(backdrop);
      sheet.hidden = false;
      backdrop.hidden = false;
      sheet.classList.add('is-open');
      MetaScope.sheet.dress(sheet, close);
      chip.setAttribute('aria-expanded', 'true');
      MetaScope.ui.layer.open(sheet, close, chip);
      // The chosen event is in view; the focus starts at the title like in every popup.
      const on = tournaments.querySelector('.scope-opt.selected');
      tournaments.scrollTop = on ? Math.max(0, on.offsetTop - tournaments.offsetTop - tournaments.clientHeight / 2 + on.offsetHeight / 2) : 0;
      document.getElementById('scope-sheet-title').focus({ preventScroll: true });
    }
    function close() {
      if (!sheet.classList.contains('is-open')) return;
      sheet.classList.remove('is-open');
      motion.leave(sheet, () => { sheet.hidden = true; }, { dir: 'down' });
      motion.leave(backdrop, () => { backdrop.hidden = true; });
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
        if (MetaScope.eventsNow) MetaScope.eventsNow();
        const row = document.querySelector('#tm-options [data-tid="' + d.tid + '"]');
        if (row) row.click();
      }
      updateChip();
    }

    chip.addEventListener('click', open);
    backdrop.addEventListener('click', close);
    const x = document.getElementById('scope-close');
    if (x) x.addEventListener('click', close);
    document.getElementById('scope-apply').addEventListener('click', apply);
    sheet.addEventListener('click', (e) => {
      const t = e.target.closest('[data-scope-tid],[data-scope-division],[data-scope-day]');
      if (!t || !draft) return;
      if (t.dataset.scopeTid !== undefined) draft.tid = t.dataset.scopeTid;
      if (t.dataset.scopeDivision !== undefined) draft.division = t.dataset.scopeDivision;
      if (t.dataset.scopeDay !== undefined) draft.day = t.dataset.scopeDay;
      paintDraft();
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

    // The orange cell that costs a deck most when no loss is clear: under 47% from 20 games
    // up, weighed by how often you meet it. One rule for the board and the phone list.
    looksWeak(m, name) {
      const all = (m && m.archetypes) || [], i = all.findIndex(a => a.name === name);
      if (i < 0) return null;
      const cost = r => (50 - r.c.win_rate) * (r.a.opp_share || 0);
      const r = all.map((a, j) => ({ a, c: (m.matrix[i] || [])[j] || {} }))
        .filter((x, j) => j !== i && !this.isUnknown(x.a.name) && x.c.games >= 20 && x.c.win_rate != null && this.bucket(x.c.win_rate) === 'unfavorable')
        .sort((x, y) => cost(y) - cost(x) || y.c.games - x.c.games)[0];
      return r ? { name: r.a.display_name || r.a.name, rate: r.c.win_rate, why: r.c.games < this.THIN_GAMES ? 'few games yet' : 'not certain yet' } : null;
    },
    bucket(rate) { const r = Number(rate); return r >= this.EVEN_HI ? 'favorable' : r <= this.EVEN_LO ? 'unfavorable' : 'even'; },
    // Seven symmetric steps around 50 for heatmap fills.
    step(rate) {
      const r = Number(rate);
      if (r > 60) return 'w3'; if (r > 55) return 'w2'; if (r >= this.EVEN_HI) return 'w1';
      if (r < 40) return 'l3'; if (r < 45) return 'l2'; if (r <= this.EVEN_LO) return 'l1';
      return 'e';
    },
    // Likely range (95%, normal approximation; ties count half).
    // A bar with a tick: what the tick means stands once at the head of the list, at the tick itself, not only behind the i.
    // `box` is the list (or the box that holds it); the words stand before it, their mark right above the first tick.
    tickSays(box, text) {
      if (!box) return;
      let cap = box.previousElementSibling;
      if (!cap || !cap.classList.contains('tick-says')) cap = null;
      if (!text || !box.querySelector('.bar > u:not([hidden])')) { if (cap) cap.remove(); return; }
      if (!cap) {
        cap = document.createElement('p'); cap.className = 'tick-says t-label';
        cap.innerHTML = '<span class="tick-says-at"><i aria-hidden="true"></i><span></span></span>';
        box.before(cap);
      }
      cap.querySelector('span > span').textContent = text;
      cap._put = () => {
        const t = box.querySelector('.bar > u:not([hidden])'), at = cap.firstElementChild, c = cap.getBoundingClientRect();
        if (!t || !c.width) return;
        const x = t.getBoundingClientRect().left + 1 - c.left;
        at.classList.toggle('is-left', x + at.offsetWidth > c.width);
        at.style.left = x.toFixed(1) + 'px';
      };
      requestAnimationFrame(cap._put); setTimeout(cap._put, 400);
      if (!this._tickWatch) { this._tickWatch = true; window.addEventListener('resize', () => document.querySelectorAll('.tick-says').forEach(c => c._put && c._put()), { passive: true }); }
    },
    interval(rate, games) {
      const n = Number(games), p = Number(rate) / 100;
      if (!n || !(p >= 0)) return null;
      const h = 1.96 * Math.sqrt(p * (1 - p) / n) * 100;
      return { lo: Math.max(0, p * 100 - h), hi: Math.min(100, p * 100 + h) };
    },
    // ---- The fact parts (space.css section 4, wave 3 law 1): a value stands with its label, never at the far end of its line.
    // A win rate bar with its likely range as a soft band on it and the words at the band. kind: win, lose, even.
    rangeBar(rate, kind, iv) {
      const at = Math.max(0, Math.min(100, Number(rate))), lo = iv && Math.round(iv.lo), hi = iv && Math.round(iv.hi);
      return '<span class="bar bar--' + kind + (iv ? ' bar--range' : '') + '" aria-hidden="true"><i style="width:' + at + '%"></i>' +
        (iv ? '<s style="left:' + iv.lo.toFixed(1) + '%;width:' + Math.max(0, iv.hi - iv.lo).toFixed(1) + '%"></s>' : '') + '<u style="left:50%"></u></span>' +
        (iv ? '<span class="bar-say" style="--at:' + iv.lo.toFixed(1) + '">likely <b>' + lo + ' to ' + hi + '%</b></span>' : '');
    },
    // Wins, losses and ties: one bar in three parts, each part with its number and word under it. what: "games" or "matches".
    recordBar(w, l, t, what) {
      w = Number(w || 0); l = Number(l || 0); t = Number(t || 0);
      const all = w + l + t, word = (n, one, many) => (n === 1 ? one : many);
      if (!all) return '';
      const part = (n, cls, one, many) => '<li class="is-' + cls + (n ? '' : ' is-none') + '" style="--n:' + n + '"><b>' + this.num(n) + '</b> ' + word(n, one, many) + '</li>';
      return '<figure class="record-fig"><figcaption><b>' + this.num(all) + '</b> ' + (what || word(all, 'game', 'games')) + '</figcaption>' +
        '<ul class="record" role="img" aria-label="' + this.num(w) + ' won, ' + this.num(l) + ' lost, ' + this.num(t) + ' tied">' +
        part(w, 'win', 'win', 'wins') + part(l, 'lose', 'loss', 'losses') + part(t, 'tie', 'tie', 'ties') + '</ul></figure>';
    },
    // "0.5 of 9 rounds" as nine small marks, filled as far as the number goes, with the sentence right under them.
    roundMarks(text, lead) {
      const m = String(text || '').match(/(under )?([\d.]+) of (\d+)/);
      if (!m) return '';
      const v = Number(m[2]), of = Math.min(18, Number(m[3]));
      let marks = '';
      for (let i = 0; i < of; i++) marks += '<i style="--f:' + Math.max(0, Math.min(1, v - i)).toFixed(2) + '"></i>';
      return '<figure class="marks-fig"><span class="marks" aria-hidden="true">' + marks + '</span><figcaption>' + (lead || 'You meet it in') + ' <b>' + (m[1] || '') + m[2] + ' of ' + m[3] + '</b> rounds</figcaption></figure>';
    },
    // A list of [label, value(, class)] as the fact grid. Values are HTML already escaped by the caller.
    factGrid(list) {
      return '<dl class="row-facts">' + list.filter(Boolean).map(f => '<div' + (f[2] ? ' class="' + f[2] + '"' : '') + '><dt>' + f[0] + '</dt><dd>' + f[1] + '</dd></div>').join('') + '</dl>';
    },
    // Whole numbers by hand: the same text as toLocaleString, without its long first call.
    num(v) { const n = Number(v || 0); return Number.isSafeInteger(n) ? String(n).replace(/\B(?=(\d{3})+$)/g, ',') : n.toLocaleString('en-US'); },
    // A deck without a finished game has no win rate: a dash, never 0.0%.
    noGames(r) { const g = r && (r.games != null ? r.games : r.total_games); return !r || r.win_rate == null || (g != null && Number(g) === 0); },
    // A rate as it is printed, rounded once, a half goes up: round1() in field_math.py does the same.
    one(v, d) { return Number(Number(v || 0).toFixed(6)).toFixed(d == null ? 1 : d); },
    winRate(r, digits) { return this.noGames(r) ? '\u2014' : this.one(r.win_rate, digits) + '%'; },
    pct(v, d) { return this.one(v, d) + '%'; },

    // Where the players without a list played: one answer, whoever asks. An event that waits
    // on a few lists is named on its own page, never as a place where most of them are.
    unlistedWhere(count) {
      const ev = (MetaScope.state.unpublished || []).filter(e => e.city || e.name).slice(0, 2);
      // The events named hold fewer players than the line counts: the rest are single lists elsewhere.
      const held = ev.reduce((n, e) => n + Number(e.players == null ? NaN : e.players), 0);
      return ev.length ? ' (' + (held < count ? 'mostly ' : '') + escapeHtml(ev.map(e => e.city || e.name).join(', ')) + ')' : '';
    },
    // One line for unpublished lists. Same wording and link on every page.
    unknownNote(row, opts) {
      opts = opts || {};
      if (!row || !row.player_count) return '';
      return '<a class="unknown-note' + (opts.cls ? ' ' + opts.cls : '') + '" href="/decks/Unknown">' +
        '<span class="unknown-note-text"><strong>' + this.num(row.player_count) + ' players</strong> without a published list yet' + this.unlistedWhere(row.player_count) + '</span>' +
        '<span class="unknown-note-go">Not ranked \u203a</span></a>';
    },
    // What an event holds in a division: players, and how far its lists are.
    // Servers that do not say answer with an empty note.
    eventNote(t, division) {
      const st = MetaScope.state, d = division || getDivision(), recent = (st.last6wIds || []).includes(t.id);
      const by = t.players_by_division || {}, n = d === 'all' ? t.players : t.players_by_division ? by[d] || 0 : null;
      const lists = t.lists === 'none' ? 'no lists yet' : t.lists === 'some' ? this.num(t.lists_in) + ' card lists' + (d === 'all' ? '' : ' in all divisions') : t.lists === 'in' ? 'lists in' : '';
      const text = !t.players || n == null ? '' : !n ? 'no players in this division' : this.num(n) + (d !== 'all' && t.lists === 'some' ? ' ' + divisionName(d) : '') + ' players' + (lists ? ', ' + lists : '');
      return { text, recent, cls: (t.lists === 'none' ? ' has-no-lists' : '') + (recent ? ' is-recent' : '') };
    },
    // Phones, upright or on their side, and small tablets under a finger: one chip
    // and one sheet for the scope, targets of 44 px. Same query as in motion.css.
    isPhone() { return window.matchMedia('(max-width: 640px), (max-width: 900px) and (pointer: coarse), (max-height: 500px) and (pointer: coarse)').matches; },
    // Enough to stand in a ranking: 30 players and 100 games.
    rankable(r) { return Number(r.player_count != null ? r.player_count : r.players) >= 30 && Number(r.games != null ? r.games : r.total_games != null ? r.total_games : r.match_count) >= 100; },
    // Small samples follow the ranked rows, in the order they came.
    rankSplit(rows) { const ranked = [], few = []; (rows || []).forEach(r => (this.rankable(r) ? ranked : few).push(r)); return { ranked, few }; },
    place(n) { return n == null || isNaN(n) ? '' : '#' + this.num(Math.round(n)); },
    scopeText() { return MetaScope.sheet.scopeText(); },

    // Whole-section state when an event has results but no lists. The results are
    // there, so the ways to them stand beside the way back. Without an eventId it
    // is the event picked in the scope, when it is one event.
    unpublishedState(what, o) {
      o = o || {};
      const ids = MetaScope.state.tournamentIds, id = o.eventId || (ids.size === 1 && !MetaScope.state.last6w ? Array.from(ids)[0] : null);
      const go = (path, text) => '<a class="btn btn-secondary btn-lg" data-does="go" href="' + path + '?t=' + encodeURIComponent(id) + '">' + text + '</a>';
      return '<div class="state-card" role="status"><strong>Decklists for ' + (o.name ? escapeHtml(o.name) : 'this event') + ' are not out yet.</strong>' +
        '<span>' + escapeHtml(what || 'Deck numbers appear here once Limitless publishes them.') + '</span>' +
        '<span class="state-acts">' + (id ? go('/players', 'See the standings') + go('/matches', 'See the matches') : '') +
        '<button type="button" class="btn btn-secondary btn-lg" data-does="commit" data-scope-reset>Back to Current Meta</button></span></div>';
    },
    // Search by words: lower case, no accents or apostrophes, hyphens and dots as
    // spaces. The server folds names the same way (fold_name in db.py).
    foldText(s) {
      return String(s == null ? '' : s).normalize('NFKD').toLowerCase().replace(/\u00df/g, 'ss')
        .replace(/[\u0300-\u036f'\u2019\u2018`\u00b4]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    },
    // True when every word of the query is in the text, in any order.
    matchesWords(text, query) {
      const have = this.foldText(text), words = this.foldText(query);
      return !words || words.split(' ').every(w => have.includes(w));
    },
    errorState(host, what, retry) {
      if (!host) return;
      host.innerHTML = _failCard('Could not load ' + what + '.', '', false);
      const b = host.querySelector('[data-retry]');
      if (b && retry) b.addEventListener('click', () => { b.disabled = true; retry(); });
      // Also on its own once the connection is back, if the card is still there.
      if (b && retry) window.addEventListener('online', () => { if (b.isConnected && !b.disabled) b.click(); }, { once: true });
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
        const rec = { el, close, opener: opener || document.activeElement, levels: [], trail: [{ id: el.id, again: this._take(el.id) }] };
        if (!this._restoring) this._stop = true;
        _layers.push(rec);
        hushToasts();
        document.body.classList.add('layer-open');
        this._push(rec);
      },
      // One history entry per popup, and one more for each sheet opened from a
      // sheet, so Back always undoes the last thing that opened.
      _push(rec) {
        // Coming back to a page: these entries are already in the history.
        if (this._restoring) { rec.levels.push(++this._restored); return; }
        // The step of a popup that just closed is still on its way out of the
        // history: wait for it, or it would take this one along.
        if (_layerIgnorePop) {
          const then = _layerIgnorePop;
          _layerIgnorePop = () => { if (typeof then === 'function') then(); if (_layers.includes(rec)) this._push(rec); };
          return;
        }
        const level = ((history.state && history.state.mdLayer) || 0) + 1;
        const key = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        try { history.pushState(Object.assign({}, history.state, { mdLayer: level, mdKey: key }), ''); rec.levels.push(level); _histLevel = level; } catch (e) { /* ignore */ }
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
        const last = rec.trail[rec.trail.length - 1];
        if (last && !last.view) last.view = this.snap(from);
        rec.trail.push({ id: to.id, again: this._take(to.id) });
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
          if (n > 1 && rec.back) { rec.levels.pop(); rec.trail.pop(); try { rec.back(); } catch (e) { /* ignore */ } continue; }
          extra += rec.extra || 0;
          try { rec.close(); } catch (e) { /* ignore */ }
          if (_layers.includes(rec)) _layers.pop();
        }
        this._popping = false;
        if (extra) this._rewind(extra);
      },
      top() { return _layers[_layers.length - 1] || null; },
      _popping: false,

      // ---- The way back. Leaving through a link inside a popup keeps the popup's
      // history entry, so Back comes to it again: same popup, same filter, same
      // row. `again[id]` says which call opens it: [module, method, arguments].
      again: {}, _ready: {}, _restoring: false, _restored: 0, _stop: false,
      // `last`: only when no call around this one has said how to come back.
      reopens(module, method, id, ready, last) {
        const o = MetaScope[module], fn = o && o[method];
        if (typeof fn !== 'function') return;
        const again = this.again;
        this._ready[module + '.' + method] = ready;
        o[method] = function (...args) {
          if (!last || !again[id]) again[id] = [module, method, args.map(a => (a && a.nodeType ? null : a))];
          return fn.apply(this, args);
        };
      },
      _take(id) { const a = this.again[id]; delete this.again[id]; return a; },
      _scroller(el) { return el.querySelector('.sheet-body, .modal-body, .qr-modal-body') || el; },
      _toggles(el) { return Array.from(el.querySelectorAll('.seg-btn, .chip')); },
      _fields(el) { return Array.from(el.querySelectorAll('input, select')); },
      _heads(el) { return Array.from(el.querySelectorAll('th[data-sort]')); },
      _sorted(th) { return th.classList.contains('sort-desc') ? 'desc' : th.classList.contains('sort-asc') ? 'asc' : ''; },
      snap(el) {
        const on = document.activeElement, at = on && el.contains(on) && on.getAttribute('href');
        return {
          top: this._scroller(el).scrollTop, at: at || '',
          on: this._toggles(el).map(b => (b.classList.contains('is-active') ? 1 : 0)),
          vals: this._fields(el).map(f => f.value),
          sort: this._heads(el).map(th => this._sorted(th)),
          rows: el.querySelectorAll('tbody tr, li').length,
        };
      },
      remember() {
        const top = this.top(), key = history.state && history.state.mdKey;
        if (!top || !key) return;
        const last = top.trail[top.trail.length - 1];
        const steps = top.trail.map(t => ({ id: t.id, again: t.again || null, view: t === last ? this.snap(top.el) : t.view || null }));
        try { sessionStorage.setItem('mdOpen:' + key, JSON.stringify(steps)); } catch (e) { /* full or private: the popup just stays closed */ }
      },
      async reopen() {
        const st = history.state || {}, depth = st.mdLayer || 0;
        if (!depth || _layers.length) return;
        let steps = null;
        try { steps = JSON.parse(sessionStorage.getItem('mdOpen:' + st.mdKey)); } catch (e) { /* ignore */ }
        this._stop = false; this._restored = 0;
        const root = document.documentElement, wait = async (ok, ms) => {
          for (let t = 0; t < ms && !this._stop; t += 60) { try { if (ok()) return true; } catch (e) { /* not yet */ } await _sleep(60); }
          return false;
        };
        const plain = id => { const e = document.getElementById(id); return e && e.classList.contains('sheet') ? ['sheet', 'open', [id]] : null; };
        let done = 0;
        root.classList.add('md-restoring');
        try {
          for (const step of steps && steps.length === depth ? steps : []) {
            const call = step.again || (done ? null : plain(step.id));
            if (!call || !MetaScope[call[0]] || !MetaScope[call[0]][call[1]]) break;
            if (!await wait(this._ready[call[0] + '.' + call[1]] || (() => true), 25000)) break;
            const was = this._restored;
            this._restoring = true;
            MetaScope[call[0]][call[1]](...call[2]);
            const up = await wait(() => this._restored > was, 9000);
            this._restoring = false;
            if (!up) break;
            done += 1;
            if (step.view) await this._apply(this.top().el, step.view);
          }
        } catch (e) { /* what is open stays open */ }
        this._restoring = false;
        root.classList.remove('md-restoring');
        // Fewer popups than entries: step off the spare ones, so no press is empty.
        if (done < depth && !this._stop) this._rewind(depth - done);
      },
      async _apply(el, v) {
        const calm = async () => { await _sleep(20); for (let i = 0; i < 80 && el.querySelector('.skel-row, .skeleton'); i++) await _sleep(60); };
        await calm();
        for (let i = 0; i < v.on.length; i++) {
          const b = this._toggles(el)[i];
          if (v.on[i] && b && !b.classList.contains('is-active') && !b.disabled) { b.click(); await calm(); }
        }
        this._fields(el).forEach((f, i) => {
          if (v.vals[i] == null || f.value === v.vals[i] || (f.tagName === 'SELECT' && !v.vals[i])) return;
          f.value = v.vals[i];
          ['input', 'change'].forEach(t => f.dispatchEvent(new Event(t, { bubbles: true })));
        });
        const h = v.sort.findIndex(Boolean);
        for (let i = 0; h >= 0 && i < 3; i++) { const th = this._heads(el)[h]; if (!th || this._sorted(th) === v.sort[h]) break; th.click(); }
        for (let i = 0; i < 12 && el.querySelectorAll('tbody tr, li').length < v.rows; i++) {
          const more = Array.from(el.querySelectorAll('#picker-more, #pair-more .btn, #mm-more .btn, .longtail-btn:not([aria-expanded="true"])')).find(b => b.offsetParent && !b.disabled);
          if (!more) break;
          more.click(); await calm();
        }
        const box = this._scroller(el);
        let moved = false;
        const stop = () => { moved = true; };
        ['pointerdown', 'wheel', 'keydown'].forEach(t => el.addEventListener(t, stop, { once: true, passive: true }));
        for (let i = 0; i < 40 && !moved && Math.abs(box.scrollTop - v.top) > 2; i++) { box.scrollTop = v.top; await _sleep(50); }
        const a = v.at && Array.from(el.querySelectorAll('a[href]')).find(x => x.getAttribute('href') === v.at);
        if (a && !moved) a.focus({ preventScroll: true });
      },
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
    // New numbers are in: full strength again, with a 160 ms fade.
    land(els) {
      this.stale(els, false);
      (Array.isArray(els) ? els : [els]).forEach(e => {
        const el = typeof e === 'string' ? document.querySelector(e) : e;
        if (!el) return;
        el.classList.remove('is-landing');
        void el.offsetWidth;
        el.classList.add('is-landing');
        el.addEventListener('animationend', ev => { if (ev.target === el) el.classList.remove('is-landing'); }, { once: true });
      });
    },

    // "My deck": one pinned deck, kept on this device. Nothing changes anywhere
    // until a deck is pinned. Pages listen for md:mydeck.
    myDeck: {
      _k: 'mdMyDeck',
      get() { try { return JSON.parse(localStorage.getItem(this._k)) || null; } catch (e) { return null; } },
      is(name) { const d = this.get(); return !!(d && d.archetype === name); },
      // Its row in a list: the deck itself, else the family that holds the pinned version.
      row(rows) {
        const d = this.get(), list = rows || [];
        return (d && (list.find(r => r.archetype === d.archetype) || list.find(r => (r.versions || []).includes(d.archetype)))) || null;
      },
      nameIn(rows) { return (this.row(rows) || {}).archetype || ''; },
      set(archetype, displayName) {
        try {
          if (archetype) localStorage.setItem(this._k, JSON.stringify({ archetype, name: displayName || archetype }));
          else localStorage.removeItem(this._k);
        } catch (e) { /* private mode: the pin just does not stick */ }
        document.dispatchEvent(new CustomEvent('md:mydeck'));
      },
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
  // Tap any matchup: the two decks face to face, the rate, at most six facts, and the ways on:
  // the cards that move it (deck page), both decks, and at the foot the matches behind it.
  // It has an address: ?matchup=Slowking~Dragapult, on a deck's own page ?matchup=Dragapult.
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
        '<button type="button" class="sheet-close btn btn-icon btn-secondary btn-lg" data-does="close" aria-label="Close"></button></div>' +
        '<div class="sheet-body"><div class="ma-duel" id="pair-duel" aria-hidden="true"></div><div id="pair-top"></div><div id="pair-actions" class="item-group rows rows--m"></div></div>' +
        '<div class="sheet-footer"><div class="acts" id="pair-foot"></div></div>';
      document.body.appendChild(el);
      return el;
    },
    // o: {deck, opponent, deckName, opponentName, rate, games, wins, losses, ties, faces, merge, cards(),
    //     mirror: the deck against itself, exact: one version whose name is also a family's,
    //     beside: true for a panel that leaves the page live from 1024 px (a sheet below)}
    // Without a rate the sheet asks for the record itself.
    // "~0.6 of 9 rounds" from any page, and the sentence of the dashboard, become one fact.
    _faces(o) {
      const m = String(o.faces || o.meet || '').match(/(under )?([\d.]+)(?: rounds?)?(?: of (\d+))/);
      return m ? (m[1] || '') + m[2] + ' of ' + m[3] + ' rounds' : '';
    },
    open(o, opener) {
      const el = this._ensure(), ui = MetaScope.ui;
      this._o = o; this._gen = (this._gen || 0) + 1;
      const a = o.deckName || o.deck, b = o.opponentName || o.opponent;
      el.dataset.object = 'matchup:' + o.deck + '|' + o.opponent;
      el.querySelector('#pair-title').textContent = o.mirror ? a + ' mirror' : a + ' against ' + b;
      this._duel(o);
      this._answer(o);
      const act = el.querySelector('#pair-actions');
      // On a deck's own page its row would lead nowhere.
      const here = location.pathname === '/decks/' + encodeURIComponent(o.deck);
      const row = (key, name) => '<a class="item row-m" data-does="go" data-vt="deck" href="/decks/' + encodeURIComponent(key) + '">' + this._art(key, 'item-media') + '<span class="item-content"><span class="item-title">Open ' + escapeHtml(name) + '</span></span><span class="item-actions"><i class="row-chev row-chev--go" aria-hidden="true"></i></span></a>';
      const cards = '<button type="button" class="item row-m" data-does="over" aria-haspopup="dialog" data-pair-cards><span class="item-content"><span class="item-title">' + (o.mirror ? 'Cards that win the mirror' : 'Cards that change it') + '</span></span><span class="item-actions"><i class="row-chev row-chev--go" aria-hidden="true"></i></span></button>';
      act.innerHTML = (!o.cards ? '' : o.cardsAsk ? '<span class="pair-cards ma-wait" aria-hidden="true"><span class="skeleton"></span></span>' : cards) +
        (o.mirror ? '' : row(o.opponent, b)) + (here ? '' : row(o.deck, a));
      act.hidden = !act.innerHTML;
      act.onclick = e => { if (e.target.closest('[data-pair-cards]')) o.cards(); };
      if (o.cards && o.cardsAsk) this._cards(act, cards);
      this._foot(o);
      this._fill();
      MetaScope.sheet.open('pair-sheet', opener, null, o.beside);
      this._address(o, here);
      if (!o.mirror && o.rate == null) this._ask();
      this._versions();
    },
    // The picture window of both cards, the one ahead ringed and larger.
    _art(key, cls) {
      const none = MetaScope.ui.isUnknown(key);
      return '<span class="art ' + cls + '" data-type="' + ((window.MetaArt && !none && MetaArt.typeOf(key)) || 'colorless') + '">' + (none ? '' : '<img alt="" data-pair-art="' + escapeHtml(key) + '">') + '<span class="art-name">' + escapeHtml(none ? 'No list' : key) + '</span></span>';
    },
    _duel(o) {
      const host = document.getElementById('pair-duel'), k = o.rate == null || !o.games || o.mirror ? 'even' : MetaScope.ui.bucket(o.rate);
      const key = o.deck + '|' + o.opponent;
      host.className = 'ma-duel is-' + k;
      if (host.dataset.key === key) return;              // the answer came in: the same pictures, another size
      host.dataset.key = key;
      host.innerHTML = this._art(o.deck, '') + (o.mirror ? '' : this._art(o.opponent, ''));
    },
    _fill() {
      const el = document.getElementById('pair-sheet'), gen = this._gen, o = this._o;
      const own = { [o.deck]: o.hint && { card_hint: o.hint, card_image_url: o.image }, [o.opponent]: o.opponentHint && { card_hint: o.opponentHint, card_image_url: o.opponentImage } };
      const draw = all => {
        if (gen !== this._gen) return;
        el.querySelectorAll('img[data-pair-art]:not([src])').forEach(img => {
          const x = own[img.dataset.pairArt] || MetaScope.deck.artOf(all, img.dataset.pairArt);
          if (!x) return;
          const show = url => { if (!url) return; img.onload = () => img.classList.add('loaded'); if (window.MetaArt) MetaArt.sized(img, url, img.closest('.ma-duel') ? 300 : 100); else img.src = url; };
          if (x.card_image_url) show(x.card_image_url); else if (x.card_hint) loadCardImage(x.card_hint, null).then(r => show(r && r.url));
        });
      };
      draw({});
      MetaScope.deck.arts().then(draw);
    },
    _answer(o) {
      const ui = MetaScope.ui, top = document.getElementById('pair-top'), n = v => ui.num(v);
      const facts = [], add = (k, v) => { if (v) facts.push('<div><dt>' + k + '</dt><dd>' + escapeHtml(v) + '</dd></div>'); };
      const asking = !o.mirror && o.rate == null && !o.asked, iv = o.rate != null && o.games ? ui.interval(o.rate, o.games) : null;
      let head = '';
      if (asking) head = '<p class="scene-num ma-wait"><span class="skeleton"></span></p>';
      // Every mirror game is one win and one loss, so only ties say anything.
      else if (o.mirror) head = '<p class="t-body">Both sides play ' + escapeHtml(o.deckName || o.deck) + ', so there is no better side.</p>';
      else if (o.rate == null || !o.games) head = '<p class="t-body">No games between them yet.</p>';
      else {
        const k = ui.bucket(o.rate), few = o.games < ui.THIN_GAMES;
        head = '<p class="scene-num ma-now"><span class="t-number' + (few ? '' : k === 'favorable' ? ' t-win' : k === 'unfavorable' ? ' t-lose' : '') + '">' + Number(o.rate).toFixed(1) + '%</span><span class="t-body">' +
          escapeHtml(o.deckName || o.deck) + (few ? ' so far, few games yet' : k === 'favorable' ? ' wins this matchup' : k === 'unfavorable' ? ' loses this matchup' : ' is even here') + '</span></p>' +
          ui.rangeBar(o.rate, few || k === 'even' ? 'even' : k === 'favorable' ? 'win' : 'lose', iv);
      }
      // One whole in three parts is one bar with its words on it; a count stands with its word; nothing sits at the far end of a line.
      let parts = '';
      if (o.games) {
        if (o.wins != null && !o.mirror) parts += ui.recordBar(o.wins, o.losses, o.ties || 0);
        else add('Games', n(o.games));
        if (o.mirror && o.ties != null) add('Ties', n(o.ties) + ' (' + Math.round(o.ties * 100 / o.games) + '%)');
      }
      parts += ui.roundMarks(this._faces(o));
      if (getDay() !== 'all') add('The matches cover', 'all days');
      top.innerHTML = head + parts + '<dl class="row-facts">' + facts.join('') + '</dl>';
    },
    // The matches of both decks stand on their own page, with both filters set.
    _foot(o) {
      const q = new URLSearchParams({ archetype: o.deck }), n = o.games && !o.exact && (!o.merge || o.merge === 'family') && getDay() === 'all' ? MetaScope.ui.num(o.games) + ' ' : '';
      if (!o.mirror) q.set('vs', o.opponent);
      document.getElementById('pair-foot').innerHTML = o.games || o.rate == null && !o.asked ? '<a class="btn btn-primary btn-xl btn-block" data-does="go" href="/matches?' + escapeHtml(q.toString()) + '">See the ' + (o.mirror ? '' : n) + 'matches</a>'
        : '<button type="button" class="btn btn-secondary btn-xl btn-block" data-does="close" onclick="MetaScope.sheet.close()">Close</button>';
    },
    // The record from the matches themselves, for a caller that knows only the two names.
    async _ask() {
      const o = this._o, gen = this._gen, q = new URLSearchParams({ division: getDivision(), merge: 'family', archetype: o.deck, opponent: o.opponent, paged: '1', limit: '1' });
      try {
        const d = await api('/api/matches?' + q.toString(), { timeoutMs: 30000 }), t = d && d.totals;
        if (gen !== this._gen) return;
        o.asked = true;
        if (t) { const g = t.won + t.lost + t.tie; Object.assign(o, { games: g, wins: t.won, losses: t.lost, ties: t.tie, rate: g ? (t.won + t.tie / 2) * 100 / g : null }); }
        this._duel(o); this._answer(o); this._foot(o); this._fill();
        motion.land(document.getElementById('pair-top'));
        this._versions();
      } catch (e) {
        if (gen === this._gen) MetaScope.ui.errorState(document.getElementById('pair-top'), 'this matchup', () => this._ask());
      }
    },
    // ---- The address. The sheet's own step in the history carries it, so Back takes it away.
    _address(o, here) {
      if (!(history.state && history.state.mdLayer)) return;
      try {
        const url = new URL(location.href);
        url.searchParams.set('matchup', here ? o.opponent : o.deck + '~' + o.opponent);
        history.replaceState(history.state, '', url);
      } catch (e) { /* the sheet is open all the same */ }
    },
    // A link that carries ?matchup= opens the sheet once the page knows its numbers.
    async fromAddress() {
      const url = new URL(location.href), said = url.searchParams.get('matchup');
      if (!said || (history.state && history.state.mdLayer)) return;
      url.searchParams.delete('matchup');
      history.replaceState(history.state, '', url);
      const page = document.body.dataset.page, onDeck = /^\/decks\/([^/]+)$/.exec(location.pathname), two = said.split('~');
      const deck = two.length > 1 ? two[0] : onDeck ? decodeURIComponent(onDeck[1]) : '', opp = two[two.length - 1];
      if (!deck || !opp) return;
      const wait = async ok => { for (let i = 0; i < 160; i++) { try { if (ok()) return true; } catch (e) { /* not yet */ } await _sleep(100); } return false; };
      if (onDeck && deck === decodeURIComponent(onDeck[1]) && await wait(() => (MetaScope.deckDetail.state.detail || {}).summary)) { MetaScope.deckDetail.openPair(opp, null, null, 'family'); return; }
      if (page === 'dashboard' && await wait(() => MetaScope.dashboard.state.matrix)) {
        const all = MetaScope.dashboard.state.matrix.archetypes || [], i = all.findIndex(x => x.name === deck), j = all.findIndex(x => x.name === opp);
        if (i >= 0 && j >= 0 && i !== j) { MetaScope.dashboard._openPairSheet(i, j, null); return; }
      }
      this.open({ deck, opponent: opp, mirror: deck === opp });
    },
    // The row stands only when cards wait behind it; without one a grey line says so.
    async _cards(act, button) {
      const o = this._o, gen = this._gen;
      let r = null;
      try { r = await o.cardsAsk(); } catch (e) { /* the row asks again */ }
      const at = act.querySelector('.pair-cards');
      if (gen !== this._gen || !at) return;
      if (!r || (r.rows || []).length) { at.outerHTML = button; motion.land(act.querySelector('[data-pair-cards]')); return; }
      motion.size(act, () => {
        at.outerHTML = '<p class="t-label pair-nocards">' + escapeHtml(r.computed === false
          ? 'Card effects are not worked out for these events yet.' : r.message || 'No single card clearly changes this matchup.') + '</p>';
      });
      motion.land(act.querySelector('.pair-nocards'));
    },
    // Which version of this deck decides the matchup. Said only when two versions
    // have 100 games each against this opponent and their gap passes the two
    // sample test at z 2.6. The numbers must be those of the sheet: the same
    // family, the same scope, so the game counts must agree.
    async _versions() {
      const o = this._o, gen = this._gen;
      if (o.mirror || !o.games || (o.merge && o.merge !== 'family') || getDay() !== 'all') return;
      const q = new URLSearchParams({ by_version: '1', division: getDivision(), archetype: o.deck, opponent: o.opponent });
      if (o.exact) q.set('opponent_exact', '1');
      let d;
      try { d = await api('/api/matches?' + q.toString(), { timeoutMs: 30000 }); }
      catch (e) { return; } // an extra line: the sheet is whole without it
      const top = document.getElementById('pair-top');
      if (gen !== this._gen || !top || !d || !d.total || d.total.games !== o.games) return;
      const split = this._split(d.versions);
      if (!split) return;
      const name = v => (v.version === o.deck ? 'Plain ' + (o.deckName || o.deck) : 'As ' + v.version), facts = top.querySelector('.row-facts');
      motion.size(top, () => facts.insertAdjacentHTML('beforeend', split.map(v => '<div class="pair-versions"><dt>' + escapeHtml(name(v)) + '</dt><dd>' + Math.round(v.rate * 100) + '%</dd></div>').join('')));
    },
    // [best, worst] of the versions with 100 games, or null when chance explains the gap.
    _split(versions) {
      const got = (versions || []).filter(v => v.games >= MetaScope.ui.THIN_GAMES)
        .map(v => ({ version: v.version, games: v.games, rate: (v.wins + 0.5 * v.ties) / v.games }))
        .sort((a, b) => b.rate - a.rate);
      if (got.length < 2) return null;
      const a = got[0], b = got[got.length - 1];
      const p = (a.rate * a.games + b.rate * b.games) / (a.games + b.games);
      const se = Math.sqrt(p * (1 - p) * (1 / a.games + 1 / b.games));
      return se > 0 && (a.rate - b.rate) / se >= 2.6 ? [a, b] : null;
    },
    // Both names with their card. The pictures come from the caller (hint, image,
    // opponentHint, opponentImage) or from the shared list of deck pictures.
    _title(host, o, a, b) {
      // Name and picture open the deck; the deck whose page this is stays a word.
      const side = (which, name, key) => {
        const go = location.pathname !== '/decks/' + encodeURIComponent(key), tag = go ? 'a' : 'span';
        return '<' + tag + ' class="pair-side"' + (go ? ' href="' + escapeHtml(MetaScope.deck.url(key)) + '"' : '') + '><span class="arch-thumb arch-thumb-ph pair-art" data-art="' + which + '"></span><span>' + escapeHtml(name) + '</span></' + tag + '>';
      };
      host.innerHTML = o.mirror ? side('deck', a + ' mirror', o.deck) : side('deck', a, o.deck) + ' <span class="pair-vs">vs</span> ' + side('opponent', b, o.opponent);
      const put = (which, hint, url) => {
        const at = host.querySelector('[data-art="' + which + '"]');
        if (at && hint && hint.card_name) at.outerHTML = '<img class="arch-thumb arch-thumb-ph pair-art" width="245" height="342" alt="" data-art-of="' + which + '"' + cardImageAttrs(hint, url) + '>';
      };
      put('deck', o.hint, o.image); put('opponent', o.opponentHint, o.opponentImage);
      fadeInImages(host);
      if (!host.querySelector('[data-art]')) return;
      const gen = this._gen;
      MetaScope.deck.arts().then(all => {
        if (gen !== this._gen) return;
        [['deck', o.deck], ['opponent', o.opponent]].forEach(([which, name]) => {
          const x = MetaScope.deck.artOf(all, name);
          if (x) put(which, x.card_hint, x.card_image_url);
        });
        fadeInImages(host);
      });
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
    MetaScope.ui.layer._stop = true; // a person moved: a popup still on its way back is dropped
    // Forward onto a popup that is closed: step off it, so no press is empty.
    if (level > was) { MetaScope.ui.layer._rewind(level - was); return; }
    if (!_layers.length) return;
    MetaScope.ui.layer.pop(level);
    if (MetaScope.syncScopeUrl) MetaScope.syncScopeUrl();
  });

  // ---- Views of one page. A tap that shows other things is one step: Back brings
  // the view before it, at its place on the page, out of what is kept. Typing, a
  // sort, a fold, "show more" and the scope change the step the page stands on.
  // page: { show(more) draws the view of the address and answers when it stands,
  //         more() what the address does not hold, address() for an address of its own }
  const _VIEWS_KEY = 'mdViews';
  MetaScope.views = {
    back: false, _page: null, _id: '', _kept: {}, _run: 0, _goal: null,
    // Answers what is kept of this step: after a reload, or on the way back from another page.
    start(page) {
      this._page = page;
      try { this._kept = JSON.parse(sessionStorage.getItem(_VIEWS_KEY)) || {}; } catch (e) { /* private mode */ }
      this._id = (history.state || {}).mdView || '';
      try {
        history.scrollRestoration = 'manual';
        if (!this._id) history.replaceState(Object.assign({}, history.state, { mdView: this._id = this._new() }), '');
      } catch (e) { /* ignore */ }
      window.addEventListener('popstate', () => this._pop());
      window.addEventListener('pagehide', () => {
        this._note();
        const last = Object.entries(this._kept).slice(-40);
        try { sessionStorage.setItem(_VIEWS_KEY, JSON.stringify(Object.fromEntries(last))); } catch (e) { /* full */ }
      });
      // A person who moves is never pulled back to the kept place.
      ['wheel', 'touchstart', 'pointerdown', 'keydown'].forEach(t => window.addEventListener(t, () => { this._goal = null; }, { passive: true, capture: true }));
      const kept = this._kept[this._id] || null;
      if (kept) this._goal = kept.y;
      return kept;
    },
    _new() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 6); },
    _note() {
      const id = this._id;
      if (!id) return;
      const y = this._goal != null ? this._goal : Math.round(window.scrollY);
      delete this._kept[id]; // the newest stands last
      this._kept[id] = { y, more: this._page.more ? this._page.more() : null };
    },
    // Call before anything of the view changes, with the change.
    step(change) {
      if (!this._page) { change(); return; }
      // A popup that just closed is still on its way out of the history.
      if (_layerIgnorePop) {
        const then = _layerIgnorePop;
        _layerIgnorePop = () => { if (typeof then === 'function') then(); else MetaScope.syncScopeUrl(); this.step(change); };
        return;
      }
      this._note();
      this._run += 1; this.back = false; this._goal = null;
      this._id = this._new();
      try { history.pushState({ mdView: this._id }, ''); } catch (e) { /* ignore */ }
      change();
    },
    async _pop() {
      const id = (history.state || {}).mdView;
      if (!id || id === this._id) return; // only a popup came or went
      this._note();
      this._id = id;
      const kept = this._kept[id] || { y: 0 }, run = ++this._run;
      this.back = true; this._goal = kept.y;
      // The scope is not part of a view: it stays as the person last set it.
      if (!this._page.address) MetaScope.syncScopeUrl();
      try { await this._page.show(kept.more || null); } catch (e) { /* the page says it itself */ }
      if (run !== this._run) return;
      this.back = false;
      this.land();
    },
    address() { return !!(this._page && this._page.address && (this._page.address(), true)); },
    // Hold the place while the last blocks open to their height.
    land(y = this._goal) {
      if (y == null) return;
      const run = this._run, until = performance.now() + 500;
      this._goal = y;
      const go = () => {
        if (run !== this._run || this._goal == null) return;
        window.scrollTo({ top: y, behavior: 'instant' });
        if (performance.now() < until) requestAnimationFrame(go); else this._goal = null;
      };
      go();
    },
  };
  document.addEventListener('keydown', e => {
    const top = _layers[_layers.length - 1];
    // Escape is Back: it undoes the last thing that opened, one step at a time.
    if (top && e.key === 'Escape' && !e.defaultPrevented) {
      e.preventDefault();
      if (top.levels.length > 1 && top.back) history.back(); else top.close();
      return;
    }
    if (!top || e.key !== 'Tab') return;
    const seen = x => x.offsetParent !== null || x === document.activeElement;
    const items = Array.from(top.el.querySelectorAll(_FOCUSABLE)).filter(seen);
    if (!items.length) return;
    const a = document.activeElement, first = items[0], last = items[items.length - 1];
    if (MetaScope.sheet.isLive(top.el)) {
      // The panel beside a live page comes right after the control that opened it:
      // Tab goes in, and out again to what follows. Nothing is held.
      const from = MetaScope.sheet._opener, on = from && from.isConnected;
      const back = a === first || a.classList.contains('sheet-title');
      if (on && a === from && !e.shiftKey) { e.preventDefault(); first.focus(); }
      else if (on && top.el.contains(a) && e.shiftKey && back) { e.preventDefault(); from.focus(); }
      else if (on && a === last && !e.shiftKey) {
        const page = Array.from(document.querySelectorAll(_FOCUSABLE)).filter(x => seen(x) && !top.el.contains(x) && x.tabIndex >= 0);
        const next = page.find(x => from.compareDocumentPosition(x) & Node.DOCUMENT_POSITION_FOLLOWING && !from.contains(x));
        if (next) { e.preventDefault(); next.focus(); }
      }
      return;
    }
    if (!top.el.contains(a)) { e.preventDefault(); first.focus(); }
    else if (e.shiftKey && (a === first || a.classList.contains('sheet-title'))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && a === last) { e.preventDefault(); first.focus(); }
  });
  // Leaving with a popup open: note what it shows, so Back finds it again. The
  // folded parts of the page that stood open are noted too.
  const _partsKey = 'mdParts:' + location.pathname;
  window.addEventListener('pagehide', () => {
    MetaScope.ui.layer.remember();
    const open = Array.from(document.querySelectorAll('#main details[open][id]')).map(d => d.id);
    try { sessionStorage.setItem(_partsKey, JSON.stringify({ open, y: Math.round(window.scrollY) })); } catch (e) { /* ignore */ }
  });
  // Pages that do not look after their own place (Decks, a deck and Players do).
  function _backToPlace() {
    const nav = (performance.getEntriesByType && performance.getEntriesByType('navigation')[0]) || {};
    if (nav.type !== 'back_forward' || !['dashboard', 'compare'].includes(document.body.dataset.page)) return;
    let was = null;
    try { was = JSON.parse(sessionStorage.getItem(_partsKey)); } catch (e) { /* ignore */ }
    if (!was) return;
    (was.open || []).forEach(id => { const d = document.getElementById(id); if (d && d.tagName === 'DETAILS') d.open = true; });
    let moved = false, n = 0;
    ['wheel', 'touchstart', 'keydown', 'pointerdown'].forEach(t => window.addEventListener(t, () => { moved = true; }, { once: true, passive: true }));
    const go = () => {
      if (moved || n++ > 60) return;
      if (Math.abs(window.scrollY - was.y) > 2) window.scrollTo(0, was.y);
      if (n < 12 || Math.abs(window.scrollY - was.y) > 2) setTimeout(go, 100);
    };
    if (was.y) go();
  }
  window.addEventListener('load', _backToPlace);
  document.addEventListener('click', e => {
    if (!e.target.closest || !e.target.closest('[data-scope-reset]')) return;
    if (MetaScope.eventsNow) MetaScope.eventsNow();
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
  // One way to write a time on this page, "23 Dec 2026", in the reader's own day.
  function _stampDate(iso) {
    const s = String(iso || ''), d = new Date(/Z$|[+-]\d\d:?\d\d$/.test(s) ? s : s + 'Z');
    return !s || isNaN(d) ? null : d;
  }
  function _stampDay(iso) {
    const d = _stampDate(iso);
    return d ? d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }).replace('Sept', 'Sep') : '';
  }
  function _stampTime(iso) {
    const d = _stampDate(iso);
    return d ? _stampDay(iso) + ', ' + d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : '';
  }
  // The newest event is the one people ask about: its check leads, then the last one of all.
  function _lastCheckLine(events) {
    const by = k => events.filter(t => t[k]).sort((a, b) => String(b[k]).localeCompare(String(a[k])))[0];
    const newest = by('date'), last = by('last_scraped_at');
    if (!last) return 'Not checked yet';
    if (!newest || newest === last) return 'Newest event last checked ' + _stampDay(last.last_scraped_at);
    return (newest.last_scraped_at ? 'Newest event last checked ' + _stampDay(newest.last_scraped_at) : 'Newest event not checked yet') +
      '. Latest check: ' + eventCity(last.name || last.url) + ', ' + _stampDay(last.last_scraped_at);
  }

  // A picture in a cropped box is an <img>: art.css (section K) keeps the face in the frame.
  function fillArt(box, url) {
    let img = box.querySelector(':scope > img');
    if (!img) { box.innerHTML = '<img alt="" decoding="async" width="245" height="342">'; img = box.firstChild; }
    if (img.getAttribute('src') === url) return;
    if (window.MetaArt && MetaArt.face) MetaArt.face(img, url);
    img.onload = () => img.classList.add('loaded');
    img.src = url;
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

  // Pictures this page has shown: key -> address. A row that is drawn again prints
  // the address in the tag, so its picture is there in the same frame.
  const _shown = new Map();
  const _artKey = (name, set, no) => [name, set || '', no || ''].join('|');
  function cardImageAttrs(hint, initialUrl) {
    if (!hint || !hint.card_name) return '';
    const known = _shown.get(_artKey(hint.card_name, hint.card_set, hint.card_number));
    return (known ? ' src="' + escapeHtml(known) + '" data-known="1"' : '') + ' data-card-image="1"' +
      ' data-card-name="' + escapeHtml(hint.card_name) + '"' +
      (hint.card_set ? ' data-card-set="' + escapeHtml(hint.card_set) + '"' : '') +
      (hint.card_number ? ' data-card-number="' + escapeHtml(hint.card_number) + '"' : '') +
      (initialUrl ? ' data-initial-url="' + escapeHtml(initialUrl) + '"' : '');
  }

  // A picture fades in the first time it is seen on a page, then just stands there.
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
        const key = _artKey(hint.card_name, hint.card_set, hint.card_number);
        img.classList.remove('loaded', placeholderClass, 'img-failed');
        const px = _cardPx(img) || 100;
        if (img.dataset.known) {
          img.classList.add('loaded', 'm-seen');
          const now = img.getAttribute('src'), want = _artFile(_plainFile(now), px);
          if (want !== now) img.src = want;   // the same card in a larger box
          return;
        }
        const ask = () => loadCardImage(hint, img.dataset.initialUrl || null, { px }).then(result => {
          if (!img.isConnected) return;
          const file = result.file || result.url;
          if (result.url) {
            img.onload = () => { img.classList.add('loaded'); _shown.set(key, file); };
            img.onerror = () => img.classList.add('loaded', placeholderClass, 'img-failed');
            img.src = file;
          } else {
            img.classList.add('loaded', placeholderClass, 'img-failed');
          }
        });
        if (img.getAttribute('loading') !== 'lazy') { ask(); return; }
        // Lazy: the loader would fetch at once. With an address in hand the
        // browser waits by itself; without one, ask when the picture is near.
        const url = img.dataset.initialUrl;
        if (!url) { _whenNear(img, ask); return; }
        const file = _artFile(url, px);
        img.onload = () => { img.classList.add('loaded'); _shown.set(key, file); };
        img.onerror = () => { ask(); };
        img.src = file;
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
        _whenNear(el, () => loadCardImage(hint, el.dataset.initialUrl || null, { px: _cardPx(el) }).then(result => {
          if (!el.isConnected) return;
          el.classList.remove('img-loading');
          if (result.url) el.style.backgroundImage = 'url(' + (result.file || result.url) + ')';
          el.classList.add('loaded');
        }));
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

  // ---------- One rule: a deck name or its picture opens that deck ----------
  // The address carries what one is looking at: division, event and day. A place
  // with its own event or division (a player, a winners row) passes them in,
  // or marks its row with data-deck-division / data-deck-t.
  MetaScope.deck = {
    // Who made the cut at one event, deck by deck; a deck there opens its best lists.
    top(t, division) {
      const div = division && division !== 'all' ? String(division).toLowerCase() : '';
      return '/top?t=' + encodeURIComponent(t) + (div ? '&division=' + div : '');
    },
    // The pictures of all decks, asked once a page.
    arts() {
      this._arts = this._arts || api('/api/archetype-images', { retry: false }).catch(() => { this._arts = null; return {}; });
      return this._arts;
    },
    // A family without an entry of its own shows the card of its first version.
    artOf(all, name) { const list = all || {}; return list[name] || list[Object.keys(list).find(k => k.startsWith(name + ' '))] || null; },
    url(name, opts) {
      const o = opts || {}, st = MetaScope.state, q = new URLSearchParams(), page = document.body.dataset;
      const division = o.division || page.deckDivision || getDivision();
      if (division) q.set('division', String(division).toLowerCase());
      const t = o.t != null && o.t !== '' ? o.t : page.deckT ? page.deckT
        : st.last6w ? 'last6w' : (st.tournamentIds && st.tournamentIds.size === 1 ? Array.from(st.tournamentIds)[0] : null);
      if (t != null) q.set('t', t);
      const day = o.day || getDay();
      if (day && day !== 'all') q.set('day', day);
      return '/decks/' + encodeURIComponent(name) + '?' + q + (o.hash ? '#' + o.hash : '');
    },
    _near(el) {
      const box = el && el.closest ? el.closest('[data-deck-division], [data-deck-t]') : null;
      return box ? { division: box.dataset.deckDivision || '', t: box.dataset.deckT || '' } : {};
    },
    // A bare /decks/<name> gets the scope; an address that has one is left alone.
    scoped(url, el) {
      const m = /^\/decks\/([^?#\/]+)(#.*)?$/.exec(String(url || ''));
      if (!m) return url;
      let name = m[1];
      try { name = decodeURIComponent(name); } catch (e) { /* keep it */ }
      return this.url(name, Object.assign(this._near(el), { hash: (m[2] || '').slice(1) }));
    },
    // The name where a link cannot stand (inside a button or another link).
    jump(name, text, cls, opts) {
      const o = opts || {};
      return '<span class="' + (cls ? cls + ' ' : '') + 'deck-jump" role="link" tabindex="0" data-deck="' + escapeHtml(name) + '"' +
        (o.division ? ' data-deck-division="' + escapeHtml(o.division) + '"' : '') + (o.t != null ? ' data-deck-t="' + escapeHtml(o.t) + '"' : '') + '>' + escapeHtml(text == null ? name : text) + '</span>';
    },
    link(name, text, cls, opts) {
      return '<a class="' + (cls || 'archetype-link') + '" href="' + escapeHtml(this.url(name, opts)) + '">' + escapeHtml(text == null ? name : text) + '</a>';
    },

    // ----- a list in hand: the best placed list of the deck in the scope -----
    _best: {},
    _ask(name, opts) {
      const o = opts || {}, division = (o.division || getDivision()), st = MetaScope.state;
      const t = o.t != null && o.t !== '' ? o.t : (st.tournamentIds && st.tournamentIds.size === 1 && !st.last6w ? Array.from(st.tournamentIds)[0] : '');
      return '/api/decks/' + encodeURIComponent(name) + '/best?size=3' + (division && division !== 'all' ? '&division=' + division : '') + (t ? '&event=' + t : '');
    },
    // Asked when the actions are drawn, so the tap itself can copy at once.
    best(name, opts) {
      const key = this._ask(name, opts);
      if (!this._best[key]) this._best[key] = api(key, { timeoutMs: 45000 }).then(d => {
        const l = ((d || {}).lists || [])[0];
        return l ? { cards: l.cards, place: l.place, name: l.name, total: l.total, event: (d.event || {}).city || (d.event || {}).name || '' } : null;
      }).catch(e => { delete this._best[key]; throw e; });
      return this._best[key];
    },
    actions(name, opts) {
      const o = opts || {};
      if (!name || MetaScope.ui.isUnknown(name)) return '';
      this.best(name, o).catch(() => {});
      return '<span class="deck-acts" data-deck="' + escapeHtml(name) + '"' + (o.division ? ' data-deck-division="' + escapeHtml(o.division) + '"' : '') +
        (o.t != null ? ' data-deck-t="' + escapeHtml(o.t) + '"' : '') + '><button type="button" class="deck-act" data-deck-copy>' + escapeHtml(o.say || 'Copy list') + '</button>' +
        '<a class="deck-act" href="' + escapeHtml(this.url(name, Object.assign({}, o, { hash: 'best-lists' }))) + '">Best 5 lists</a></span>';
    },
    async copy(btn) {
      const box = btn.closest('[data-deck]'), opts = this._near(box);
      const text = this.best(box.dataset.deck, opts).then(l => {
        if (!l) throw new Error('none');
        return { l, text: MetaScope.deckDetail._toPtcgLiveText(l.cards) };
      });
      try {
        // The promise goes to the clipboard itself, so the tap still counts on a phone.
        if (window.ClipboardItem && navigator.clipboard.write) {
          await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text.then(x => new Blob([x.text], { type: 'text/plain' })) })]);
        } else await navigator.clipboard.writeText((await text).text);
        const l = (await text).l;
        motion.say(btn, 'Copied ' + MetaScope.ui.place(l.place) + (l.event ? ', ' + l.event : ''));
      } catch (e) {
        const none = await text.then(() => false, x => x && x.message === 'none');
        if (none) { motion.refuse(btn); motion.say(btn, 'No list yet'); }
        else toast('Could not copy. Open Best 5 lists and copy there.', 'error');
      }
    },
    init() {
      if (this._on || !document.addEventListener) return;
      this._on = true;
      // Any plain deck link takes the scope along, the moment it is reached.
      const dress = e => {
        const a = e.target && e.target.closest ? e.target.closest('a[href^="/decks/"]') : null;
        if (!a) return;
        const href = a.getAttribute('href'), next = this.scoped(href, a);
        if (next !== href) a.setAttribute('href', next);
      };
      ['pointerdown', 'touchstart', 'focusin', 'mouseover', 'contextmenu'].forEach(n => document.addEventListener(n, dress, { capture: true, passive: true }));
      // The picture beside a name does what the name does. The name stays the one tab stop.
      const pictured = at => {
        const pic = at && at.closest ? at.closest('.arch-name-cell > .arch-thumb, .win-art > .arch-thumb, .mrow--deck > .ma-art, #matches-table td > .ma-art, .ma-head .ma-art') : null;
        const box = pic && pic.closest('.arch-name-cell, .win-p, .mrow--deck, td, .ma-head');
        return box ? box.querySelector('.deck-jump[data-deck], a[href^="/decks/"]') : null;
      };
      const open = (e, el) => {
        e.preventDefault(); e.stopPropagation();
        const url = this.url(el.dataset.deck, this._near(el));
        if (e.ctrlKey || e.metaKey || e.button === 1) window.open(url, '_blank'); else MetaScope.go(url, el);
      };
      document.addEventListener('click', e => {
        const c = e.target.closest ? e.target.closest('[data-deck-copy]') : null;
        if (c) { e.preventDefault(); e.stopPropagation(); this.copy(c); return; }
        const el = e.target.closest ? e.target.closest('.deck-jump[data-deck]') : null;
        if (el) { open(e, el); return; }
        const link = pictured(e.target);
        if (!link) return;
        if (link.matches('.deck-jump')) { open(e, link); return; }
        e.preventDefault(); e.stopPropagation();
        const url = this.scoped(link.getAttribute('href'), link);
        if (e.ctrlKey || e.metaKey) window.open(url, '_blank'); else MetaScope.go(url, link);
      }, true);
      document.addEventListener('auxclick', e => { const el = e.target.closest ? e.target.closest('.deck-jump[data-deck]') : null; if (el && e.button === 1) open(e, el); }, true);
      document.addEventListener('keydown', e => {
        if (e.key !== 'Enter') return;
        const el = e.target.closest ? e.target.closest('.deck-jump[data-deck]') : null;
        if (el && el === e.target) open(e, el);
      }, true);
      const go = MetaScope.go;
      MetaScope.go = (url, row) => go(this.scoped(url, row), row);
    },
  };

  MetaScope.deck.init();

  function archetypeLink(name, opts) {
    if (!name) return '<span class="muted">Unknown</span>';
    return '<a class="archetype-link" href="' + escapeHtml(MetaScope.deck.url(name, opts)) + '">' + escapeHtml(name) + '</a>';
  }

  function divisionLabel(d) {
    if (!d) return '<span class="muted">—</span>';
    return '<span class="div-chip div-chip--' + escapeHtml(String(d).toLowerCase()) + '">' + escapeHtml(d) + '</span>';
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
    const leaving = !!modalEl._leave;
    if (!modalEl.classList.contains('hidden') && !leaving) return;
    const opener = document.activeElement;
    motion.stay(modalEl);
    modalEl.classList.remove('hidden');
    document.body.classList.add('modal-open');
    const close = () => closeModal(modalEl);
    MetaScope.ui.layer.open(modalEl, close, opener);
    MetaScope.sheet.dress(modalEl, close);
    const title = modalEl.querySelector('.sheet-titles > :first-child');
    if (title) title.focus({ preventScroll: true });
    modalEl.querySelectorAll('[data-close]').forEach(el => { el.onclick = close; });
  }
  function closeModal(modalEl) {
    if (!modalEl || modalEl.classList.contains('hidden') || modalEl._leave) return;
    document.body.classList.remove('modal-open');
    MetaScope.ui.layer.closed(modalEl);
    motion.leave(modalEl, () => modalEl.classList.add('hidden'));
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
      ? '<span class="family-pill" title="Merged from ' + r.variant_count + ' versions">' + r.variant_count + ' versions</span>'
      : '';
    const thumbHtml = r.card_hint
      ? '<img class="arch-thumb arch-thumb-ph" width="245" height="342" alt="" loading="lazy"' +
        cardImageAttrs(r.card_hint, r.card_image_url) + '>'
      : '<div class="arch-thumb arch-thumb-ph"></div>';
    const name = ui.deckName(r);
    const link = '<a class="archetype-link" href="/decks/' + encodeURIComponent(r.archetype) + '">' + escapeHtml(name) + '</a>';
    const mine = ui.myDeck.row([r]) ? '<span class="my-deck-tag">My deck</span>' : '';
    return '<tr data-archetype="' + escapeHtml(r.archetype) + '">' +
      '<td><div class="arch-name-cell">' + thumbHtml + '<span title="' + escapeHtml(name) + '">' + link + ' ' + mine + variantBadge + categoryBadgeHtml(r.card_category || null) + '</span></div></td>' +
      '<td class="numeric">' + ui.num(r.player_count) + '</td>' +
      '<td class="numeric">' + fix(r.usage_share, 1) + '%</td>' +
      '<td class="numeric">' + ui.winRate(r) + '</td>' +
      '<td class="numeric col-cut">' + (r.cut_index != null ? Number(r.cut_index).toFixed(2) + 'x ' : '') + bandChipHtml(r.cut_band) + '</td>' +
      '<td class="numeric">' + (r.avg_placing == null ? '—' : ui.place(r.avg_placing)) + '</td>' +
      '<td class="numeric col-day2">' + (r.day2_conversion == null ? '—' : Number(r.day2_conversion).toFixed(0) + '%') + '</td>' +
      '<td class="numeric">' + (r.consistency_score == null ? '—' : '<span class="badge ' + consistencyColor(r.consistency_score) + '">' +
        Number(r.consistency_score).toFixed(0) + '</span>') + '</td>' +
      '</tr>';
  }

  // Wire up the Families/Variants segmented toggle inside any container.
  // Closed, folds share a row of the grid. An open one needs the page's width, so all of
  // them take the 12 columns, one under the other, and slide there.
  function foldsShareRow(host, folds, cards) {
    folds = folds.filter(f => f && f.querySelector);
    // The fold that was pressed keeps its place and takes the row, the other goes under it.
    const wide = (on, own) => {
      if (!host || !host.classList || host.classList.contains('has-open') === on) return;
      motion.flip(host, () => {
        host.classList.toggle('has-open', on);
        folds.forEach(x => { const c = x.closest && x.closest(cards); if (c) c.classList.toggle('is-behind', on && x !== own); });
      }, cards);
    };
    folds.forEach(f => {
      const s = f.querySelector('summary');
      if (s) s.addEventListener('click', () => { if (!f.open) wide(true, f); });
      f.addEventListener('toggle', () => wide(folds.some(x => x.open), f));
    });
  }
  function initSegToggle(rootSelector, mode, onChange) {
    const root = (typeof rootSelector === 'string') ? document.querySelector(rootSelector) : rootSelector;
    if (!root) return;
    const btns = root.querySelectorAll('.seg-btn:not(a)');   // a link in the row goes to its own page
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

  /* @part dashboard */
  // Last good view: the newest successful answers for the default scope, per
  // division, so a slow server never means an empty page. At most 3 scopes.
  const lastGood = {
    KEY: 'mdLastGood:v1',
    all() { try { return JSON.parse(localStorage.getItem(this.KEY)) || []; } catch (e) { return []; } },
    read(scope) { return this.all().find(x => x.scope === scope) || null; },
    put(scope, block, data) {
      if (MetaScope.loads.savedAt()) return; // a copy is not a newer answer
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
      return d.getDate() + ' ' + d.toLocaleDateString('en-US', { month: 'short' }) + ' ' + d.getFullYear() + ', ' +
        d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    },
  };

  // The five blocks load, fail and retry on their own.
  // The closed line of the tech card until its verdict is in: never a name alone.
  const AMM_ASK = 'Is it worth a slot? Open to see.';
  const DASH_BLOCKS = {
    meta:   { path: '/api/meta', merge: true, timeout: 45000, what: 'the deck numbers', saved: true,
              hosts: ['#scatter-bar-list', '#meta-scatter', '#callout-stack', '#archetype-rows'] },
    cards:  { path: '/api/signal-cards', merge: true, timeout: 45000, what: 'the insights', saved: true,
              hosts: ['#insights-carousel'] },
    matrix: { path: '/api/matchup-matrix', merge: true, timeout: 45000, what: 'the matchups', saved: true,
              hosts: ['#matchup-matrix', '#mobile-matchup-list'] },
    conv:   { path: '/api/conversion', merge: true, timeout: 30000, what: 'the Day 2 conversion', saved: true,
              near: '#conversion-card', hosts: ['#conversion-grid'] },
    amm:    { path: '/api/anti-meta', merge: false, timeout: 30000, what: 'the Clefairy numbers',
              near: '#anti-meta-card', hosts: ['#amm-stats'] },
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
      this._skel = {};
      Object.values(DASH_BLOCKS).forEach(b => b.hosts.concat('#field-note').forEach(sel => {
        const el = document.querySelector(sel);
        if (el) this._skel[sel] = el.innerHTML;
      }));
      this._placeFieldCard();
      this._wireControls();
      this._initFolds();
      this._initBoard();
      this._initMine();
      this._initNear();
      this._initWhy();
      const view = this._readView();
      // Paint the saved view before the first request, so a slow server still
      // shows numbers, clearly marked with the time they were saved.
      this._paintSaved();
      await initDivisionTabs(() => this.load());
      initDaySelect(() => this.load());
      if (view) setTimeout(() => this._openView(view), 0);
      await this.load();
    },
    // A deck in a list of the dashboard: Row M that goes to the deck. cols: [key, value(r)]; the column that is sorted by
    // is the one number a phone shows, a wide screen shows all of them under the table head.
    _deckRow(r, cols, on, desc) {
      const ui = MetaScope.ui, name = ui.deckName(r);
      return '<a class="item row-m view-row" href="/decks/' + encodeURIComponent(r.archetype) + '" data-vt="deck" data-does="go" data-object="deck:' + escapeHtml(r.archetype) + '" data-archetype="' + escapeHtml(r.archetype) + '" data-art-colour="' + escapeHtml(r.archetype) + '">' +
        '<span class="item-media art"><img class="arch-thumb arch-thumb-ph" width="245" height="342" alt="" loading="lazy"' + cardImageAttrs(r.card_hint || { card_name: r.archetype }, r.card_image_url) + '></span>' +
        '<span class="item-content"><span class="item-title">' + escapeHtml(name) + (ui.myDeck.row([r]) ? ' <span class="my-deck-tag">My deck</span>' : '') + '</span>' + (desc ? '<span class="item-desc">' + desc + '</span>' : '') + '</span>' +
        '<span class="view-nums" style="--n:' + cols.length + '">' + cols.map(c => '<span class="view-num' + (c[0] === on ? ' is-on' : '') + '">' + c[1](r) + '</span>').join('') + '</span>' +
        '<span class="item-actions"><i class="row-chev row-chev--go" aria-hidden="true"></i></span></a>';
    },
    _DECK_COLS() {
      const ui = MetaScope.ui, fix = (v, d, u) => (v == null ? '\u2014' : Number(v).toFixed(d) + u);
      return [['player_count', r => ui.num(r.player_count)], ['usage_share', r => fix(r.usage_share, 1, '%')], ['win_rate', r => ui.winRate(r)],
        ['cut_index', r => fix(r.cut_index, 2, 'x')], ['avg_placing', r => (r.avg_placing == null ? '\u2014' : ui.place(r.avg_placing))],
        ['day2_conversion', r => fix(r.day2_conversion, 0, '%')], ['consistency_score', r => fix(r.consistency_score, 0, '')]];
    },
    _deckDesc(r) { return r.variant_count > 1 ? r.variant_count + ' versions' : ''; },
    _emptyRows(text) { return '<p class="t-label view-empty">' + text + '</p>'; },
    // The full views have an address: /?view=day2, chart, decks. A link opens the view over the page, Back closes it.
    _VIEWS: { day2: 'openConversionModal', chart: 'openChartModal', decks: 'openArchetypeModal' },
    _readView() {
      let view = '';
      try {
        const u = new URL(location.href); view = u.searchParams.get('view') || '';
        if (view === 'matchups') { this._viewDeck = u.searchParams.get('deck') || ''; return view; }   // not over the page: its place on the page
        if (view) { u.searchParams.delete('view'); u.searchParams.delete('deck'); history.replaceState(history.state, '', u); }   // the page under the view keeps the plain address
      } catch (e) { /* ignore */ }
      return this._VIEWS[view] ? view : '';
    },
    _openView(view) {
      if (view !== 'matchups') { if (this._VIEWS[view]) this[this._VIEWS[view]](); return; }
      // Waits for the matchups, then stands at them with the asked deck open.
      let tries = 0;
      const go = () => {
        const deck = this._viewDeck, phone = MetaScope.ui.isPhone(), fold = document.getElementById('mm-fold');
        const at = phone ? document.querySelector('#mobile-matchup-list details.matrix-deck') : document.querySelector('#matchup-matrix .mx-row[data-deck]');
        if (!at) { if (++tries < 60) setTimeout(go, 250); return; }
        if (phone && fold) fold.open = true;
        const pick = deck && Array.from(document.querySelectorAll(phone ? '#mobile-matchup-list details.matrix-deck' : '#matchup-matrix .mx-row[data-deck]'))
          .find(e => (e.dataset.deck || e.dataset.archetype || e.querySelector('summary, .matrix-row-text').textContent).trim().toLowerCase().indexOf(deck.toLowerCase()) === 0);
        if (pick && phone) pick.open = true;
        else if (pick) { const b = pick.querySelector('.mx-rowbtn'); if (b && b.getAttribute('aria-expanded') !== 'true') b.click(); }
        (pick || (phone ? fold : document.getElementById('matchup-matrix-section'))).scrollIntoView({ block: 'start' });
      };
      go();
    },
    _viewAddress(view) {
      let tries = 0;
      const set = () => {
        // Written on the step the view opened, never on the page's own step.
        if (!(history.state && history.state.mdLayer)) { if (++tries < 30) setTimeout(set, 20); return; }
        try { const u = new URL(location.href); u.searchParams.set('view', view); history.replaceState(history.state, '', u); } catch (e) { /* ignore */ }
      };
      set();
    },
    // One i per module: the sheet shows the part that was asked for.
    _initWhy() {
      document.addEventListener('click', e => {
        const b = e.target.closest && e.target.closest('.mod-why[data-why]');
        const sheet = document.getElementById('dash-why-sheet');
        if (!b || !sheet) return;
        sheet.querySelectorAll('[data-why-part]').forEach(part => {
          const on = part.dataset.whyPart === b.dataset.why, h = part.querySelector('h4');
          part.hidden = !on;
          if (on && h) { sheet.querySelector('.sheet-title').textContent = h.textContent; h.hidden = true; }
        });
        MetaScope.sheet.open('dash-why-sheet', b);
      });
    },
    // Phones: the field card follows the insights. Wider: it follows conversion,
    // and from 641 to 1023 px the field card stands above the matchups by itself.
    // The template places them before the first frame with the same function.
    _placeFieldCard() {
      const place = () => {
        if (window.MDPlaceField) window.MDPlaceField();
        const callouts = document.getElementById('callouts-details');
        if (callouts && !window.matchMedia('(max-width: 640px)').matches) callouts.open = true;
      };
      ['(max-width: 640px)', '(max-width: 1023px)'].forEach(q => window.matchMedia(q).addEventListener('change', place));
      place();
    },
    // A block with `near` sits far down the page. It is asked for once it comes
    // within 1,200 px of the screen, so a quick look costs fewer calls.
    _initNear() {
      this._close = {};
      this._batch = new Set();
      const late = Object.keys(DASH_BLOCKS).filter(k => DASH_BLOCKS[k].near);
      const cards = late.map(k => document.querySelector(DASH_BLOCKS[k].near));
      late.forEach((key, i) => {
        const r = cards[i] && cards[i].getBoundingClientRect();
        this._close[key] = !window.IntersectionObserver || !r || (r.top < window.innerHeight + 1200 && r.bottom > -1200);
      });
      if (!window.IntersectionObserver) return;
      const watch = new IntersectionObserver(seen => seen.forEach(e => {
        const key = late[cards.indexOf(e.target)];
        this._close[key] = e.isIntersecting;
        // Came near after this view's calls went out: ask now.
        if (!e.isIntersecting || this._batchGen !== this._loadGen || this._batch.has(key)) return;
        this._batch.add(key);
        this._loadBlock(key, this._loadGen, this._loadCtrl.signal);
      }), { rootMargin: '1200px 0px' });
      cards.forEach(card => { if (card) watch.observe(card); });
    },
    _wanted(key) { return !DASH_BLOCKS[key].near || !this._close || this._close[key]; },

    // A choice to open a closed line is kept for the visit.
    _initFolds() {
      foldsShareRow(document.getElementById('dash-folds'), ['archetype-details', 'amm-details'].map(id => document.getElementById(id)), '.fold-card');
      ['amm-details', 'archetype-details', 'callouts-details'].forEach(id => {
        const fold = document.getElementById(id);
        if (!fold) return;
        fold.addEventListener('toggle', () => {
          // Wider screens hold the highlighted decks open: that is nobody's choice.
          if (id === 'callouts-details' && !window.matchMedia('(max-width: 640px)').matches) return;
          try { sessionStorage.setItem('mdFold:' + id, fold.open ? '1' : '0'); } catch (e) { /* private mode */ }
        });
      });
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
        document.getElementById('insights-carousel').classList.toggle('is-pinned', !!MetaScope.ui.myDeck.get()); // the row's height, see page-dashboard.css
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
          // Not asked about until it comes near: dimmed says it is not checked.
          if (!this._wanted(key)) this._stale(key, true);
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
      // The line speaks for what is being checked; a far block waits dimmed.
      const times = Object.keys(this._savedAt)
        .filter(k => !DASH_BLOCKS[k].near || this._failed[k] || (this._batch && this._batch.has(k)))
        .map(k => this._savedAt[k]);
      if (!times.length) { el.hidden = true; el.textContent = ''; return; }
      const when = lastGood.when(Math.min.apply(null, times));
      const failed = Object.keys(this._savedAt).filter(k => this._failed[k]);
      el.hidden = false;
      el.classList.toggle('is-failed', !!failed.length);
      if (!failed.length) {
        el.textContent = 'Numbers saved ' + when + '. Checking for newer ones.';
        return;
      }
      el.innerHTML = '<span>Could not check for newer numbers. Showing numbers saved ' + escapeHtml(when) + '.</span>' +
        '<button type="button" class="btn btn-ghost">Try again</button>';
      el.querySelector('button').addEventListener('click', () => {
        failed.forEach(k => { this._failed[k] = false; });
        MetaScope.loads.retry();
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
      this._batch = new Set(keys.filter(k => this._wanted(k)));
      keys.forEach(key => {
        const failed = MetaScope.loads.has('dash-' + key), wanted = this._batch.has(key);
        MetaScope.loads.forget('dash-' + key);
        if (this._has[key] === scope && !failed) { this._stale(key, !wanted && !!this._savedAt[key]); return; }
        if (wanted && this._has[key] && !this._savedAt[key]) this._stale(key, true);
        else this._skeleton(key);
        // A far block keeps nothing of the last view.
        if (!wanted) delete this._has[key];
        delete this._savedAt[key];
      });
      this._savedLine();

      // Debounce: wait 300 ms before sending requests, but not the first ones.
      // Rapid filter clicks no longer flood the server with concurrent batches.
      // IMPORTANT: also resolve on abort so the awaiting promise never hangs
      // forever if a newer load() call fires and cancels this one mid-wait.
      clearTimeout(this._loadDebounce);
      if (gen > 1) await new Promise(resolve => {
        this._loadDebounce = setTimeout(resolve, 300);
        signal.addEventListener('abort', resolve, { once: true });
      });
      if (signal.aborted) { this._barDone(); return; }

      const asked = keys.filter(k => this._wanted(k));
      this._batch = new Set(asked);
      this._batchGen = gen;
      const pending = new Set(asked);
      const all = asked.map(key => this._loadBlock(key, gen, signal).then(() => {
        if (gen !== self._loadGen) return;
        pending.delete(key);
        self._barAdv(30 + Math.round(((asked.length - pending.size) / asked.length) * 65), 350);
      }));
      await Promise.allSettled(all);
      if (gen === self._loadGen) this._barDone();
    },
    _loadBlock(key, gen, signal) {
      const b = DASH_BLOCKS[key];
      const div = getDivision();
      const scope = this._scopeKey();
      const save = this._isDefaultScope();
      const url = b.path + '?division=' + div + (b.merge ? '&merge=' + this.state.mode : '');
      const loads = MetaScope.loads;
      if (!this._savedAt[key]) loads.start('dash-' + key);
      return api(url, { timeoutMs: b.timeout, signal }).then(data => {
        if (gen !== this._loadGen) return;
        const sig = getDay() + JSON.stringify(data);
        const unchanged = this._has[key] === scope && this._sig[key] === sig;
        this._failed[key] = false;
        delete this._savedAt[key];
        // Off the list first: the card must be gone before the numbers land.
        loads.done('dash-' + key);
        this._cardState(false, key);
        if (!unchanged) this._render(key, data);
        this._stale(key, false, !unchanged);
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
        const retry = () => this._loadBlock(key, this._loadGen, this._loadCtrl.signal);
        if (this._has[key] === scope) {
          loads.fail('dash-' + key, e, { keep: true, retry });
          this._savedLine();
          return;
        }
        delete this._has[key];
        delete this._savedAt[key];
        this._error(key);
        loads.fail('dash-' + key, e, {
          what: b.what + ' for ' + _scopeWord(), retry,
          hosts: key === 'meta' ? ['#field-state'] : b.hosts,
          quiet: () => this._skeleton(key), card: () => this._error(key),
        });
        this._savedLine();
      });
    },
    _stale(key, on, land) {
      const ui = MetaScope.ui;
      const els = key === 'meta' ? ['.dash-row-3', '#field-card', '#archetype-summary-card .table-wrap'] : DASH_BLOCKS[key].hosts;
      if (on) ui.stale(els, true); else if (land) ui.land(els); else ui.stale(els, false);
      // The folded rows repeat one of these numbers in their title.
      if (key === 'meta') ui.stale(['#callouts-preview', '#top10-preview'], on);
      if (key === 'amm') ui.stale('#amm-preview', on);
    },
    // The popularity card and the summary table share one state box each.
    _cardState(state, key) {
      if (key && key !== 'meta') return;
      const card = document.querySelector('.dash-row-3');
      const sum = document.getElementById('archetype-summary-card');
      [card, sum, document.getElementById('field-card')].forEach(el => { if (el) el.classList.toggle('is-state', !!state); });
    },
    _skeleton(key) {
      const ui = MetaScope.ui;
      const set = (sel, html) => { const el = document.querySelector(sel); if (el) { el.classList.remove('is-stale'); el.removeAttribute('aria-busy'); el.innerHTML = html; } };
      // The page ships with these shapes; the same ones come back here.
      const back = sel => set(sel, (this._skel || {})[sel] || '');
      if (key === 'meta') {
        this._pageNote(false);
        this._cardState(false);
        this.state.stats = [];
        const chart = document.getElementById('meta-scatter');
        if (chart && window.Plotly) window.Plotly.purge(chart);
        if (chart) chart.classList.remove('is-empty');
        ['#callouts-preview', '#top10-preview'].forEach(sel => set(sel, ''));
        this._moveGen = (this._moveGen || 0) + 1;
        set('#field-move', '');
        set('#open-archetype-modal-btn', 'All decks');
      } else if (key === 'cards') this._clearMarks(); else if (key === 'amm') set('#amm-preview', AMM_ASK);
      DASH_BLOCKS[key].hosts.concat(key === 'meta' ? ['#field-note'] : []).forEach(back);
    },
    // Clear what the block repeats elsewhere; the card itself comes from loads.
    _error(key) {
      const say = (id, t) => { const el = document.getElementById(id); if (el) el.textContent = t; };
      if (key === 'meta') {
        this._cardState(true);
        this.state.stats = [];
        say('callouts-preview', 'Did not load'); say('top10-preview', 'Did not load');
        say('summary-state', 'This table comes with the deck numbers above.');
      } else if (key === 'cards') this._clearMarks();
      else if (key === 'amm') say('amm-preview', 'Did not load.');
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
    // The one event the scope names, when it names one.
    _chosenEvent() {
      const st = MetaScope.state;
      if (st.last6w || st.tournamentIds.size !== 1) return null;
      const id = Array.from(st.tournamentIds)[0];
      return this._eventsNow().find(e => e.id === id) || null;
    },
    _eventsNow() {
      const list = MetaScope.state.events;
      return list && list.length ? list : this._eventList || [];
    },
    // The same request the scope picker makes; asked at once, it is one call.
    _events() {
      if (this._eventsNow().length) return Promise.resolve(this._eventsNow());
      return api('/api/settings/tournaments-list', { timeoutMs: 12000 }).then(list => (this._eventList = list || []));
    },
    // An event with results and no lists: say so, never show empty rankings.
    // On Day 2 such an event sends no rows at all, so the event list says it.
    _noLists() {
      const { known, unknown } = MetaScope.ui.splitKnown(this.state.stats);
      if (known.length) return false;
      if (unknown && unknown.player_count) return true;
      const ev = this._chosenEvent();
      return !!ev && ev.lists === 'none';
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
        note.innerHTML = on ? this._noListsNote() : '';
      }
      page.parentElement.classList.toggle('has-no-lists', !!on);
    },
    _noListsNote() {
      const ev = this._chosenEvent(), why = 'Deck numbers appear here once Limitless publishes them.';
      const newest = this._eventsNow().filter(e => e.lists === 'in')
        .sort((a, b) => String(b.date).localeCompare(String(a.date)) || b.id - a.id)[0];
      if (!ev || !newest) return MetaScope.ui.unpublishedState(why);
      const link = (href, text) => '<a class="btn btn-ghost" href="' + href + '">' + text + '</a>';
      return '<div class="state-card" role="status"><strong>Decklists for this event are not out yet.</strong><span>' + why + '</span>' +
        '<span class="state-acts">' + link('/players?t=' + ev.id, 'See the standings') + link('/matches?t=' + ev.id, 'See the matches') +
        link('/?t=' + newest.id, 'Newest event with lists: ' + escapeHtml((newest.location || newest.name).split(',')[0])) + '</span></div>';
    },
    _renderMeta() {
      const none = this._noLists();
      this._pageNote(none);
      this._cardState(none);
      if (none) {
        const ui = MetaScope.ui;
        const f = document.getElementById('field-state'), t = document.getElementById('summary-state');
        if (f) f.innerHTML = ui.unpublishedState('Deck shares and win rates appear here once lists are published.');
        if (t) t.innerHTML = '<div class="state-card" role="status"><strong>Top 10 decks</strong><span>The deck table appears once lists are published.</span></div>'; // the ways on stand once, at the top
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
      // Which event is chosen, and when it was last checked, come from the event list.
      const rows = this.state.stats, { known, unknown } = MetaScope.ui.splitKnown(rows);
      if ((!known.length || unknown) && !this._eventsNow().length) {
        this._events().then(list => {
          if (!list.length || rows !== this.state.stats) return;
          if (known.length) this._renderUnknownNote(); else this._renderMeta();
        }).catch(() => { /* the page goes on without the date */ });
      }
    },
    _renderUnknownNote() {
      const host = document.getElementById('field-note');
      if (!host) return;
      host.innerHTML = this._unknownNote(MetaScope.ui.splitKnown(this.state.stats).unknown);
    },
    // The shared note, plus the day the missing lists were last looked for.
    _unknownNote(unknown) {
      const html = MetaScope.ui.unknownNote(unknown);
      const wait = (MetaScope.state.unpublished || [])[0];
      const ev = html && wait && this._eventsNow().find(e => e.id === wait.id);
      const m = ev && /^\d{4}-(\d\d)-(\d\d)/.exec(ev.last_checked || '');
      if (!m) return html;
      const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m[1]) - 1];
      return html.replace('</span><span class="unknown-note-go">',
        '. <span class="unknown-checked">Checked ' + Number(m[2]) + ' ' + month + ' ' + ev.last_checked.slice(0, 4) + '.</span></span><span class="unknown-note-go">');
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

    renderAntiMeta(data) {
      const el = document.getElementById('amm-stats');
      if (!el) return;
      const preview = document.getElementById('amm-preview');
      // The closed line says how many targets there are.
      const line = text => { if (preview) preview.textContent = text ? text[0].toUpperCase() + text.slice(1) : AMM_ASK; };
      line('');
      if (!data || data.total_players === 0) {
        line('no player data in this scope.');
        el.innerHTML = '<div class="amm-no-data">No player data available for the current filter.</div>';
        return;
      }
      if (this._noLists()) {
        line('this needs published lists.');
        el.innerHTML = MetaScope.ui.unpublishedState('The Clefairy numbers need published lists.');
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
          ? '<img class="amm-target-thumb amm-thumb-ph" width="245" height="342" alt="" loading="lazy"' +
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
              '<div class="amm-target-name">' + MetaScope.deck.link(t.family, t.display_name || t.family, 'amm-deck') + '</div>' +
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
          '<div class="amm-prize-label">Chance to prize your Lillie\'s Clefairy ex</div>' +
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
        'skip':   'Few targets',
        '1-copy': 'Some targets',
        '2-copy': 'Many targets',
      }[data.recommendation] || 'Few targets';

      // How lists with and without the card did against those decks. A comparison, not a cause.
      const cmp = data.card_results || {}, w = cmp.with, o = cmp.without;
      const side = (s, head) => '<div class="amm-prize-col"><div class="amm-prize-copies">' + head + '</div>' +
        '<div class="amm-prize-pct">' + (s && s.games >= 20 ? s.win_rate.toFixed(1) + '%' : '\u2013') + '</div>' +
        '<div class="amm-prize-note">' + (s ? MetaScope.ui.num(s.games) : 0) + ' games' + (s && s.games < MetaScope.ui.THIN_GAMES ? ', few' : '') + '</div></div>';
      const resultSection = w && o ? '<div class="amm-prize amm-results"><div class="amm-prize-label">Win rate against these decks</div><div class="amm-prize-cols">' +
        side(w, 'Lists with it') + '<div class="amm-prize-sep"></div>' + side(o, 'Lists without it') +
        '</div><p class="amm-why">These are different decks, so the gap does not show what the card does.</p></div>' : '';

      line(Math.round(data.combined_pct) + '% of the field runs a deck weak to it.');
      el.innerHTML =
        headerHtml +
        '<div class="amm-targets">' + targetRows + '</div>' +
        '<hr class="amm-divider">' +
        combinedRow +
        resultSection +
        prizeSection +
        '<div class="amm-rec ' + recClass + '">' +
          '<span class="amm-rec-badge">' + escapeHtml(recLabel) + '</span>' +
          '<span class="amm-rec-reason">' + escapeHtml(data.recommendation_reason) + '</span>' +
        '</div>';
      fadeInImages(el);
    },

    _drawScatter() {
      if (!window.MetaScopeCharts || !MetaScopeCharts.scatter || !MetaScope.ui.splitKnown(this.state.stats).known.length) return;
      if (!this._chartNear) {
        // The numbers are in: an empty box of the chart's height, not a grey shape.
        const box = document.getElementById('meta-scatter');
        if (box && box.querySelector('.skel-row')) box.innerHTML = '';
        return this._initChartWatch();
      }
      MetaScopeCharts.scatter('meta-scatter', this.state.stats, {
        fullscreen: false, labelTopN: 8, labelOver: 2, picks: this._picks, showAll: this.state.chartAll, art: true,
        colorBy: this.state.chartColor, pinned: MetaScope.ui.myDeck.nameIn(this.state.stats),
        onRender: info => this._chartControls('scatter', info),
      });
    },
    // The chart library is large and phones never show the chart: it is fetched
    // when a chart is about to be drawn. charts.js draws once it is in.
    _needPlotly(id, draw) {
      if (window.Plotly) return;
      MetaScope.decksList._plotly().catch(() => {
        const box = document.getElementById(id);
        if (box) MetaScope.ui.errorState(box, 'the chart', () => { box.innerHTML = ''; draw(); });
      });
    },
    // Drawn only once it comes within 600 px of the screen. The box holds its
    // height before that, so nothing moves.
    _initChartWatch() {
      const box = document.getElementById('meta-scatter');
      if (this._chartWatch || !box) return;
      if (!window.IntersectionObserver) { this._chartNear = true; this._drawScatter(); return; }
      this._chartWatch = new IntersectionObserver(seen => {
        if (!seen.some(e => e.isIntersecting)) return;
        this._chartWatch.disconnect();
        this._chartNear = true;
        this._drawScatter();
      }, { rootMargin: '600px 0px' });
      this._chartWatch.observe(box);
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
      // Callouts beside or under the chart: sleeper, overplayed, sweet spot.
      // They are picked first, because the chart rings them.
      const host = document.getElementById('callout-stack');
      if (!host) return;
      this._picks = [];
      const preview = document.getElementById('callouts-preview');
      if (preview) preview.textContent = '';
      const { known } = ui.splitKnown(this.state.stats);
      if (!known.length) {
        const chart = document.getElementById('meta-scatter');
        if (chart) {
          if (window.Plotly) window.Plotly.purge(chart);
          chart.classList.add('is-empty');
          chart.innerHTML = '<p class="muted chart-empty">No decks in this scope.</p>';
        }
        host.innerHTML = '<div class="ds-empty">No decks in this scope.</div>';
        return;
      }
      // A recommendation needs 30+ players and 100+ games behind it.
      const eligible = known.filter(s => (s.player_count || 0) >= ui.FEW_PLAYERS && (s.games || 0) >= ui.MIN_PICK_GAMES);
      if (!eligible.length) {
        host.innerHTML = '<div class="ds-empty">No deck has 30 players and 100 games yet, so there is nothing to highlight.</div>';
        this._drawScatter();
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
        { tag: 'Sleeper', pick: sleeper,
          tagline: 'Low usage, strong results. An under-the-radar pick.' },
        { tag: 'Overplayed', pick: overplayed,
          tagline: 'Popular but underdelivering. Easy to over-prepare for it.' },
        { tag: 'Sweet Spot', pick: sweetSpot,
          tagline: 'Heavy usage and winning. The meta benchmark.' },
      ];
      const val = (num, lab, tip) => '<span class="pick-stat"' + (tip ? ' title="' + tip + '"' : '') + '><b>' + num + '</b> <span>' + lab + '</span></span>';
      host.innerHTML = cards.map(c => {
        const tag = '<span class="badge pick-tag">' + escapeHtml(c.tag) + '</span>';
        if (!c.pick) return '<div class="tile pick is-none is-empty"><span class="tile-text"><span class="t-label">' + escapeHtml(c.tag) + '</span><span class="tile-name">No deck qualifies yet</span></span></div>';
        const a = c.pick.a;
        return '<a class="tile pick lit" href="/decks/' + encodeURIComponent(a.archetype) + '" data-vt="deck" data-art-colour="' + escapeHtml(a.archetype) + '">' +
          '<span class="art"><img class="arch-thumb arch-thumb-ph pick-art" width="245" height="342" alt="" loading="lazy"' +
            cardImageAttrs(a.card_hint || { card_name: a.archetype }, a.card_image_url) + '></span>' +
          '<span class="tile-text"><span class="t-label">' + escapeHtml(c.tag) + '</span><span class="tile-name"><span class="t-clip">' + escapeHtml(ui.deckName(a)) + '</span><i class="row-chev row-chev--go" aria-hidden="true"></i></span>' +
          '<span class="tile-num"' + (c.pick.vsField ? ' title="Win rate weighted by what you will face"' : '') + '>' + c.pick.rate.toFixed(1) + '%</span>' +
          '<span class="t-label pick-what">' + (c.pick.vsField ? 'wins against this field' : 'of its games won') + '</span></span>' +
          '</a>';
      }).join('');
      if (preview) preview.textContent = [...new Set(cards.filter(c => c.pick).map(c => ui.deckName(c.pick.a)))].join(', ');
      const pt = document.getElementById('picks-title'), sl = cards[0].pick || cards[2].pick;
      const found = cards.filter(c => c.pick).length;
      if (pt && sl) pt.textContent = ['', 'One deck', 'Two decks', 'Three decks'][found] + ' worth a look';
      // The map's heading: popular decks whose likely range stands above 50%.
      const mt = document.getElementById('map-title');
      if (mt) {
        mt.textContent = MetaScopeCharts.mapTitle(known);
      }
      this._picks = cards.filter(c => c.pick).map(c => ({ archetype: c.pick.a.archetype, word: c.tag }));
      fadeInImages(host);
      this._redrawCharts();   // the module, and the full view when it stands open before the numbers came (/?view=chart)
    },
    // The field board in charts.js reads two things from the page around it.
    _initBoard() {
      // The deck numbers can land after the grid: the board then fills its share
      // ticks and "few" marks into places that are already there.
      const bars = this.renderBarList;
      this.renderBarList = (...args) => {
        const out = bars.apply(this, args);
        queueMicrotask(() => { if (window.MetaScopeCharts && MetaScopeCharts.matrix.stats) MetaScopeCharts.matrix.stats(); });
        return out;
      };
      // Its column head sticks under the scope bar, whatever that bar's height.
      const bar = document.getElementById('filters-bar');
      if (bar && window.ResizeObserver) new ResizeObserver(() => {
        if (bar.offsetHeight) document.documentElement.style.setProperty('--md-filters-h', bar.offsetHeight + 'px');
      }).observe(bar);
    },
    renderMobileMatchupList() {
      const host = document.getElementById('mobile-matchup-list');
      if (!host) return;
      const m = this.state.matrix, ui = MetaScope.ui;
      ui.stale(host, false);
      const empty = () => this._noLists() ? ui.unpublishedState('Matchups appear here once lists are published.')
        : '<p class="muted">No matchups with 20 games in this scope.</p>';
      if (m && !(m.archetypes || []).length) { host.innerHTML = empty(); return; }
      if (!m || !(m.archetypes || []).length || m.archetypes.every(a => a.opp_share == null)) { host.innerHTML = ''; return; }
      const pin = ui.myDeck.nameIn(this.state.stats) || (ui.myDeck.get() || {}).archetype;
      const known = m.archetypes.map((a, i) => i).filter(i => !ui.isUnknown(m.archetypes[i].name));
      // Same rule as the grid: a deck with no 20 game matchup is left out, and counted.
      const order = known.filter(i => known.some(j => j !== i && ((m.matrix[i][j] || {}).games || 0) >= 20));
      const hidden = known.length - order.length;
      const at = pin ? order.findIndex(i => m.archetypes[i].name === pin) : -1;
      if (at > 0) order.unshift(order.splice(at, 1)[0]);
      // Any number of decks open, to read two side by side, and one sort for all of them, kept while the page lives.
      const seen = this._mmView || (this._mmView = this._readMmView());
      if (!this.state.mmSort) this.state.mmSort = seen.sort || 'faced';
      // The pinned deck stands first and closed: its card above has the answer already.
      if (!Array.isArray(seen.open)) seen.open = seen.open ? [seen.open] : [];
      const setOpen = (name, on) => { seen.open = seen.open.filter(n => n !== name).concat(on ? name : []); };
      const rowsOfAll = () => 'Show all ' + order.length + ' decks';
      host.innerHTML = (order.length ? '' : empty()) + order.map((i, at) => {
        const a = m.archetypes[i], mine = pin === a.name;
        const img = a.card_hint || a.card_image_url
          ? '<img class="arch-thumb arch-thumb-ph md-art" width="245" height="342" alt="" loading="lazy"' +
            cardImageAttrs(a.card_hint || { card_name: a.name }, a.card_image_url) + '>'
          : '<span class="arch-thumb arch-thumb-ph md-art"></span>';
        // The two that weigh most, picked by the server like every such sentence.
        const rated = known.filter(j => j !== i).map(j => ({ o: m.archetypes[j], c: m.matrix[i][j] }))
          .filter(r => r.c && r.c.games >= ui.FEW_GAMES && r.c.win_rate != null);
        const part = (r, cls, word) => '<span class="' + cls + '">' + word + ' <b>' +
          escapeHtml(r.display_name || r.name) + '</b> <em>' + r.rate.toFixed(0) + '%</em></span>';
        const calls = a.calls || {}, top = (calls.wins || [])[0], low = (calls.losses || [])[0];
        const bw = (top ? part(top, 'is-win', 'beats') : '') + (low ? part(low, 'is-loss', 'loses to') : '');
        const weak = bw ? null : ui.looksWeak(m, a.name);
        const stat = (a.opp_share != null ? a.opp_share.toFixed(1) + '% of the field' : '') +
          (a.win_rate != null ? ' \u00b7 ' + a.win_rate.toFixed(1) + '% win rate' : '');
        return '<details class="matrix-deck' + (at < 8 ? '' : ' matrix-deck--more') + '" data-i="' + i + '"' + (seen.open.includes(a.name) ? ' open' : '') + '><summary><a class="md-art" tabindex="-1" aria-hidden="true" href="' + escapeHtml(MetaScope.deck.url(a.name)) + '">' + img + '</a>' +
          '<span class="md-text">' + MetaScope.deck.link(a.name, a.display_name || a.name, 'md-name') +
          '<span class="md-bw">' + (bw || (weak ? '<span>Looks weak to <b>' + escapeHtml(weak.name) + '</b> (' + weak.rate.toFixed(0) + '%), ' + weak.why + '</span>' : rated.length ? 'No clear win or loss yet' : 'Too few games to call')) + '</span></span>' +
          (mine ? '<span class="my-deck-tag">My deck</span>' : '') + '</summary>' +
          '<div class="matrix-deck-body"><p class="md-caption md-stat">' + stat + '</p>' + this._mmBody(i) + '</div></details>';
      }).join('') + (order.length > 8 ? '<button type="button" class="btn btn-secondary btn-lg btn-block md-more" data-does="more" data-mmore aria-expanded="' +
        host.classList.contains('is-all') + '">' + (host.classList.contains('is-all') ? 'Show first 8' : rowsOfAll()) +
        '</button>' : '') + (hidden ? '<p class="muted mx-hidden-note">' + hidden + (hidden === 1 ? ' deck is' : ' decks are') +
        ' hidden: no matchup with 20 games yet.</p>' : '');
      fadeInImages(host);
      this._paintPairs(m, order.slice(0, 3));
      const nameOf = d => this.state.matrix.archetypes[+d.dataset.i].name;
      host.querySelectorAll('details.matrix-deck').forEach(d => {
        d.addEventListener('toggle', () => {
          setOpen(nameOf(d), d.open && !d.classList.contains('is-closing'));
          this._keepMmView();
        });
      });
      const paintBody = d => {
        const body = d.querySelector('.matrix-deck-body');
        const stat = body.querySelector('.md-stat');
        body.innerHTML = this._mmBody(+d.dataset.i);
        body.prepend(stat);
      };
      host.onclick = e => {
        const more = e.target.closest('[data-mmore]');
        if (more) {
          let on = false;
          motion.size(host, () => { on = host.classList.toggle('is-all'); });
          more.textContent = on ? 'Show first 8' : rowsOfAll();
          more.setAttribute('aria-expanded', String(on));
          return;
        }
        const d = e.target.closest('details.matrix-deck');
        if (!d) return;
        const sum = e.target.closest('summary');
        if (sum) {
          if (e.target.closest('a')) return; // a way to the deck, not a fold
          setOpen(nameOf(d), !d.open || d.classList.contains('is-closing'));
          this._keepMmView();
          return;
        }
        const sort = e.target.closest('[data-msort]');
        const all = e.target.closest('[data-mall]');
        if (sort || all) {
          const name = nameOf(d), body = d.querySelector('.matrix-deck-body');
          if (sort) {
            // Sorting slides the rows of this deck; the closed ones are redrawn unseen.
            this.state.mmSort = sort.dataset.msort;
            motion.swap(body, () => paintBody(d), 'a.signal-row', el => el.dataset.j);
            host.querySelectorAll('details.matrix-deck').forEach(x => { if (x !== d) paintBody(x); });
          } else {
            const more = seen.all || (seen.all = {});
            more[name] = !more[name];
            motion.size(body, () => paintBody(d));
          }
          this._keepMmView();
          const back = body.querySelector(sort ? '[data-msort="' + this.state.mmSort + '"]' : '[data-mall]');
          if (back) back.focus({ preventScroll: true });
          return;
        }
        // A plain tap opens the matchup; modifier clicks still follow the link.
        const row = e.target.closest('a.signal-row');
        if (!row || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        this._openPairSheet(+d.dataset.i, +row.dataset.j, row);
      };
    },
    // The open deck and the sort of the phone list are there again after Back.
    _keepMmView() {
      try { sessionStorage.setItem('mdMmView', JSON.stringify(Object.assign({}, this._mmView, { sort: this.state.mmSort }))); } catch (e) { /* ignore */ }
    },
    _readMmView() {
      const nav = (performance.getEntriesByType && performance.getEntriesByType('navigation')[0]) || {};
      try { return nav.type === 'back_forward' ? JSON.parse(sessionStorage.getItem('mdMmView')) || {} : {}; } catch (e) { return {}; }
    },
    _mmBody(i) {
      const m = this.state.matrix, ui = MetaScope.ui, a = m.archetypes[i];
      const sorted = this.state.mmSort || 'faced';
      const whole = !!(((this._mmView || {}).all || {})[a.name]);
      const rows = [];
      m.archetypes.forEach((o, j) => {
        const c = m.matrix[i][j];
        if (i === j || ui.isUnknown(o.name) || !c || c.games < 5 || c.win_rate == null) return;
        rows.push({ j, o, rate: c.win_rate, games: c.games, share: o.opp_share || 0 });
      });
      if (!rows.length) return '<p class="signal-empty">Not enough rounds against the top decks yet.</p>';
      // Under 30 games never tops Worst or Best; it drops to the end.
      const few = r => (r.games < 10 ? 2 : r.games < ui.FEW_GAMES ? 1 : 0);
      rows.sort(sorted === 'worst' ? (x, y) => few(x) - few(y) || x.rate - y.rate
        : sorted === 'best' ? (x, y) => few(x) - few(y) || y.rate - x.rate : (x, y) => y.share - x.share);
      const name = a.display_name || a.name;
      const tabs = [['faced', 'Most faced'], ['worst', 'Worst'], ['best', 'Best']].map(([k, t]) =>
        '<button type="button" class="seg-btn' + (sorted === k ? ' is-active' : '') + '" data-msort="' + k +
        '" aria-pressed="' + (sorted === k) + '">' + t + '</button>').join('');
      const body = (whole ? rows : rows.slice(0, 8)).map(r => {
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
        (rows.length > 8 ? '<button type="button" class="btn btn-secondary btn-md md-all" data-does="more" data-mall aria-expanded="' + whole + '">' +
          (whole ? 'Show first 8' : 'Show all ' + rows.length) + '</button>' : '');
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
        beside: true,
        deck: a.name, opponent: b.name, deckName: a.display_name || a.name, opponentName: b.display_name || b.name,
        rate: c.win_rate, games: c.games, wins: c.wins, losses: c.losses, ties: c.ties,
        meet: b.opp_share != null ? 'You meet it in ' + (b.opp_share * this._meet(0).of / 100 < 0.05 ? '' : 'about ') +
          this._meet(b.opp_share).n + ' of ' + this._meet(0).of + ' rounds.' : '',
        merge: this.state.mode,
        hint: a.card_hint, image: a.card_image_url, opponentHint: b.card_hint, opponentImage: b.card_image_url,
      }, opener);
      if (window.MetaScopeCharts && MetaScopeCharts.matrix.mark) MetaScopeCharts.matrix.mark();
    },
    // A named matchup against a deck that is not on the grid.
    _openCallSheet(a, o, opener) {
      MetaScope.pairSheet.open({
        beside: true, deck: a.name, opponent: o.name, deckName: a.display_name || a.name, opponentName: o.display_name || o.name,
        rate: o.rate, games: o.games, wins: o.wins, losses: o.losses, ties: o.ties,
        meet: 'You meet it in ' + (o.share * this._meet(0).of / 100 < 0.05 ? '' : 'about ') + this._meet(o.share).n + ' of ' + this._meet(0).of + ' rounds.',
        merge: this.state.mode, hint: a.card_hint, image: a.card_image_url,
      }, opener);
    },
    renderBarList() { return motion.swap('#scatter-bar-list', () => this._renderBarList(), 'li'); },
    _renderBarList() {
      const host = document.getElementById('scatter-bar-list');
      if (!host) return;
      const ui = MetaScope.ui;
      const known = ui.splitKnown(this.state.stats).known.slice().sort((a, b) => b.usage_share - a.usage_share);
      const phoneRows = ui.isPhone();
      const top = known.slice(0, phoneRows ? 5 : 8);
      // My deck is always in view, even outside the most played.
      const mine = ui.myDeck.row(known);
      if (mine && !top.includes(mine)) top.push(mine);
      const max = top.length ? top[0].usage_share : 1;
      const moving = top.some(r => r.trend && r.trend.recent_events >= 2 && r.trend.direction !== 'none');
      document.querySelectorAll('.field-list .field-hint').forEach(hint => {
        hint.hidden = !moving;
        if (moving) hint.textContent = 'Arrows: share in the last ' + top.find(r => r.trend && r.trend.recent_events >= 2).trend.recent_events + ' events.';
      });
      const you = this._youRates();
      this._youFrame(you);
      const TREND = { up: ['▲', 'rising'], down: ['▼', 'falling'], flat: ['•', 'steady'] };
      host.innerHTML = top.map(r => {
        const name = ui.deckName(r);
        // A trend needs two events: with one it only repeats the share.
        const moved = r.trend && r.trend.recent_events >= 2;
        const t = moved && TREND[r.trend.direction];
        const isMine = mine === r;
        const thumb = r.card_hint
          ? '<img class="arch-thumb arch-thumb-ph bar-thumb" width="245" height="342" alt="" loading="lazy"' + cardImageAttrs(r.card_hint, r.card_image_url) + '>'
          : '<span class="arch-thumb arch-thumb-ph bar-thumb"></span>';
        // Under 30 players or 100 games the rate is drawn quietly and says so.
        const few = !ui.rankable(r);
        const chip = !you || you.day ? null : isMine ? { html: '<span class="mine-chip mine-me" title="My deck" aria-hidden="true">Mine</span>', say: '' } : this._youChip(you.map[r.archetype], you);
        const label = name + (isMine ? ', my deck' : '') + ', ' + r.usage_share.toFixed(1) + '% share, ' +
          (ui.noGames(r) ? 'no games yet' : ui.winRate(r) + ' win rate') + (few ? ', few players or games' : '') +
          (t && r.trend.recent_share != null ? ', ' + t[1] + ', ' + r.trend.recent_share.toFixed(1) + '% in the last ' + r.trend.recent_events + ' events' : '') +
          (chip ? chip.say : '');
        // Phone: a row is a picture, a name and one number. The rest opens in place.
        if (phoneRows) {
          const art = r.card_hint
            ? '<img class="arch-thumb arch-thumb-ph face-img" width="245" height="342" alt="" loading="lazy"' + cardImageAttrs(r.card_hint, r.card_image_url) + '>' : '';
          const trendLine = t && r.trend.recent_share != null ? '<div><dt>Share, last ' + r.trend.recent_events + ' events</dt><dd>' + t[0] + ' ' + r.trend.recent_share.toFixed(1) + '%</dd></div>' : '';
          const yours = chip && !isMine;
          return '<li><details class="row-l' + (isMine ? ' is-mine' : '') + '" data-art-colour="' + escapeHtml(r.archetype) + '"><summary class="item" aria-label="' + escapeHtml(label) + '">' +
            '<span class="item-media art">' + art + '</span>' +
            '<span class="item-content"><span class="item-title">' + escapeHtml(name) + '</span>' +
              '<span class="bar" aria-hidden="true"><i style="width:' + Math.max(2, r.usage_share / max * 100).toFixed(0) + '%"></i></span></span>' +
            '<span class="item-actions"><span class="row-num">' + (yours ? chip.html : r.usage_share.toFixed(1) + '%') + '</span><i class="row-chev" aria-hidden="true"></i></span></summary>' +
            '<div class="row-more"><dl class="row-facts">' +
              (yours ? '<div><dt>Share of the field</dt><dd>' + r.usage_share.toFixed(1) + '%</dd></div>' : '') +
              '<div><dt>Win rate' + (few ? ', few games' : '') + '</dt><dd>' + ui.winRate(r) + '</dd></div>' + trendLine + '</dl>' +
              '<a class="btn btn-secondary btn-lg btn-block" data-does="go" href="/decks/' + encodeURIComponent(r.archetype) + '" data-vt="deck">Open ' + escapeHtml(name) + '</a></div></details></li>';
        }
        return '<li><a class="bar-row' + (isMine ? ' is-mine' : '') + '" href="/decks/' + encodeURIComponent(r.archetype) + '" aria-label="' + escapeHtml(label) + '">' +
          thumb +
          '<span class="bar-main"><span class="bar-title"><span class="bar-name">' + escapeHtml(name) + '</span>' +
            (isMine ? '<span class="my-deck-tag">My deck</span>' : '') + '</span>' +
          '<span class="bar-track share-bar"><i class="bar-fill" style="width:' + Math.max(2, r.usage_share / max * 100).toFixed(0) + '%"></i></span></span>' +
          // The arrow is the share's trend. It stands before the share, never
          // between the two numbers, where it reads as a falling win rate.
          '<span class="bar-share"><span class="bar-trend bar-trend--' + (moved ? r.trend.direction : 'none') + '"' +
            (t ? ' title="share ' + t[1] + ' over the last ' + r.trend.recent_events + ' events"' : '') + ' aria-hidden="true">' + (t ? t[0] : '') + '</span>' +
            r.usage_share.toFixed(1) + '%</span>' +
          (chip ? chip.html : '') +
          '<span class="bar-wr' + (few ? ' is-few' : '') + '">' + ui.winRate(r) + (few ? '<small>few</small>' : '') + '</span></a></li>';
      }).join('') || '<li class="bar-empty">No decks in this scope.</li>';
      host.classList.toggle('rows', phoneRows); host.classList.toggle('rows--l', phoneRows);
      fadeInImages(host);
      const all = document.querySelector('.field-all'); if (all && phoneRows && known.length) all.textContent = 'See all ' + ui.num(known.length) + ' decks';
      this._faceLine(top);
    },
    // The two numbers are printed, not only their gap: the share beside the bar is of all events.
    // Under the eight rows: the largest rise and the largest fall in share, among
    // those rows and in those words (the Rising card looks at every deck), for
    // the decks whose arrow the server has proved (a point and three errors).
    _faceLine(shown) {
      const el = document.getElementById('field-move');
      if (!el) return;
      const rows = shown.filter(r => r.usage_share >= 2 && r.trend && r.trend.delta != null && r.trend.baseline_share != null && r.trend.recent_events >= 2);
      const most = (dir, sign) => rows.filter(r => r.trend.direction === dir)
        .sort((a, b) => sign * (b.trend.delta - a.trend.delta))[0] || null;
      const up = most('up', 1), down = most('down', -1);
      const part = (word, r) => r ? ' <span>' + word + ': ' + MetaScope.deck.link(r.archetype, MetaScope.ui.deckName(r), 'field-move-deck') + ' ' +
        Number(r.trend.baseline_share).toFixed(1) + ' to ' + Number(r.trend.recent_share).toFixed(1) + '%.</span>' : '';
      el.innerHTML = up || down ? (up ? part('Up among these', up) + part('Down', down) : part('Down among these', down)).trim() +
        ' <span>Last ' + (up || down).trend.recent_events + ' events against the earlier ones.</span>' : '';
    },
    renderTable() { return motion.swap('#archetype-rows', () => this._renderTable(), '.view-row', 'data-archetype'); },
    _renderTable() {
      // Dashboard preview: the 10 most played, then sorted as asked. Sorting
      // never swaps in decks outside those 10.
      const ui = MetaScope.ui;
      const known = ui.splitKnown(this.state.stats).known;
      const ten = known.slice().sort((a, b) => b.usage_share - a.usage_share).slice(0, 10);
      const top = sortRows(ten, this.state.sortKey, this.state.sortDir, this.state.sortNumeric);
      const tbody = document.getElementById('archetype-rows');
      const preview = document.getElementById('top10-preview');
      if (preview) preview.textContent = ten.slice(0, 3).map(r => ui.deckName(r)).join(', ') + (known.length > 3 ? ' and more' : '');
      const all = document.getElementById('open-archetype-modal-btn');
      if (all) all.textContent = known.length > 1 ? 'See all ' + ui.num(known.length) + ' decks' : 'See all decks';
      if (!top.length) { tbody.innerHTML = this._emptyRows('No decks here yet'); return; }
      const cols = this._DECK_COLS(), on = this.state.sortKey === 'archetype' ? 'usage_share' : this.state.sortKey;
      tbody.innerHTML = top.map(r => this._deckRow(r, cols, on, this._deckDesc(r))).join('');
      fadeInImages(tbody);
    },
    _wireRows(tbody) {
      tbody.querySelectorAll('tr[data-archetype]').forEach(tr => {
        tr.addEventListener('click', (e) => {
          if (e.target.closest('a')) return;
          MetaScope.go('/decks/' + encodeURIComponent(tr.dataset.archetype), tr);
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
      this._viewAddress('chart');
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
      if (window.MetaScopeCharts && MetaScopeCharts.scatter) {
        MetaScopeCharts.scatter('meta-chart-fullscreen', stats, {
          fullscreen: true, highlight: q, labelTopN: 12, showAll: this.state.chartAll,
          picks: this.state.chartMode === this.state.mode ? this._picks : [],
          colorBy: this.state.chartColor, pinned: MetaScope.ui.myDeck.nameIn(this.state.stats),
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
                MetaScopeCharts.mapRate(d).toFixed(1) + '%</span></a></li>').join('');   // the rate the map draws
            }
          },
        });
      }
    },
    // -------- Conversion module --------
    // The newest event whose lists are in, whatever the scope: one tap to who made its cut.
    async _paintTopLink() {
      const a = document.getElementById('cv-top'), div = getDivision() === 'all' ? 'masters' : getDivision();
      let list = [];
      try { list = await this._events(); } catch (e) { return; }   // the plain link stands
      const e = list.filter(x => x.lists === 'in').sort((x, y) => String(y.date).localeCompare(String(x.date)))[0];
      const n = e && (e.players_by_division || {})[div];
      if (!n) return;
      // The cut its size speaks of, as in app/deck_best.py.
      const cut = [128, 64, 32, 16].find(c => c * 4 <= n) || 8;
      // The way to the top cut stands once, under the podium of the last cut.
      const href = MetaScope.deck.top(e.id, div) + '&cut=' + cut;
      if (a) { a.href = href; a.textContent = eventCity(e.name) + ': who made the top ' + cut; }
      this._paintPodium(e, div, href, eventCity(e.name));
    },
    // Phone: for each of the most played decks, the deck it beats and the deck it loses to, as two cards.
    _paintPairs(m, order) {
      const host = document.getElementById('pairs-list');
      if (!host) return;
      const by = {}; m.archetypes.forEach(a => { by[a.name] = a; });
      const side = (r, cls, word) => {
        if (!r) return '<div class="tile is-none"><span class="art"></span><span class="tile-text"><span class="t-label">' + word + '</span><span class="tile-name">Not clear yet</span></span></div>';
        const o = by[r.name] || {}, name = r.display_name || r.name;
        const img = o.card_hint || o.card_image_url ? '<img class="arch-thumb arch-thumb-ph" width="245" height="342" alt="" loading="lazy"' +
          cardImageAttrs(o.card_hint || { card_name: r.name }, o.card_image_url) + '>' : '';
        return '<a class="tile lit" href="/decks/' + encodeURIComponent(r.name) + '" data-vt="deck" data-art-colour="' + escapeHtml(r.name) + '" aria-label="' + escapeHtml(word + ' ' + name + ', ' + r.rate.toFixed(0) + '% win rate') + '">' +
          '<span class="art">' + img + '</span>' +
          '<span class="tile-text"><span class="t-label">' + word + '</span><span class="tile-name"><span class="t-clip">' + escapeHtml(name) + '</span><i class="row-chev row-chev--go" aria-hidden="true"></i></span><span class="tile-num ' + cls + '">' + r.rate.toFixed(0) + '%</span></span></a>';
      };
      const decks = order.map(i => m.archetypes[i]);
      const say = a => {   // the finding, ten words at most
        const c = a.calls || {}, w = (c.wins || [])[0], l = (c.losses || [])[0], n = x => x.display_name || x.name;
        return w && l ? n(a) + ' beats ' + n(w) + '. Loses to ' + n(l) + '.' : w ? n(a) + ' beats ' + n(w) + '.' : l ? n(a) + ' loses to ' + n(l) + '.' : 'No clear win or loss for ' + n(a) + ' yet.';
      };
      host.innerHTML = '<div class="seg seg--lg seg--fill" role="group" aria-label="Most played decks">' + decks.map((a, k) =>
          '<button type="button" class="seg-item" data-does="pick" id="pair-tab-' + k + '" aria-controls="pair-panel-' + k + '" aria-pressed="' + (k === 0) + '" data-pair="' + k + '">' + escapeHtml(a.display_name || a.name) + '</button>').join('') + '</div>' +
        decks.map((a, k) => { const c = a.calls || {};
          return '<div class="tiles-2 pair-panel" id="pair-panel-' + k + '" aria-labelledby="pair-tab-' + k + '"' + (k ? ' hidden' : '') + '>' +
            side((c.wins || [])[0], 't-win', 'Beats') + side((c.losses || [])[0], 't-lose', 'Loses to') + '</div>'; }).join('');
      const title = document.getElementById('pairs-title');
      const pick = k => {
        host.querySelectorAll('.seg-item').forEach((b, i) => { b.setAttribute('aria-pressed', String(i === k)); });
        host.querySelectorAll('.pair-panel').forEach((p, i) => { p.hidden = i !== k; });
        if (title && decks[k]) title.textContent = say(decks[k]);
      };
      host.querySelectorAll('.seg-item').forEach((b, k) => { b.addEventListener('click', () => pick(k)); });
      if (decks.length) pick(0);
      const sec = document.getElementById('pairs-section'); if (sec) sec.hidden = !order.length;
      fadeInImages(host);
    },
    // Who stood highest at the newest event: three decks as a podium. Asked for when Day 2 comes near the screen.
    _paintPodium(e, div, href, city) {
      const sec = document.getElementById('podium-section'), host = document.getElementById('podium');
      if (!sec || !host || sec.dataset.ev === e.id + '|' + div) return;
      sec.dataset.ev = e.id + '|' + div;
      const go = () => api('/api/event-top?event=' + e.id + '&division=' + div + '&cut=8', { retry: false }).then(d => {
        const decks = ((d && d.decks) || []).filter(x => x.best != null).sort((x, y) => x.best - y.best).slice(0, 3);
        host.classList.remove('is-waiting');
        if (!decks.length) { sec.hidden = true; return; }
        const stats = this.state.stats || [];
        host.innerHTML = decks.map((x, i) => {
          const r = stats.find(q => q.archetype === x.archetype) || {};
          const img = r.card_hint ? '<img class="arch-thumb arch-thumb-ph" width="245" height="342" alt="" loading="lazy"' + cardImageAttrs(r.card_hint, r.card_image_url) + '>' : '';
          return '<a class="podium-step podium-step--' + (i + 1) + '" href="/decks/' + encodeURIComponent(x.archetype) + '" data-art-colour="' + escapeHtml(x.archetype) + '" aria-label="' + escapeHtml((x.name || x.archetype) + ', best place ' + x.best) + '">' +
            '<span class="card-pic lit">' + img + '</span><span class="podium-place">' + MetaScope.ui.place(x.best) + '</span>' +
            '<span class="podium-name">' + escapeHtml(x.name || x.archetype) + '</span></a>';
        }).join('');
        fadeInImages(host);
        const t = document.getElementById('podium-title'); if (t) t.textContent = decks[0].best === 1 ? (decks[0].name || decks[0].archetype) + ' won ' + city : 'The best decks at ' + city;
        host.classList.add('is-arriving');
        const l = document.getElementById('podium-link'); if (l) { l.href = href; l.textContent = 'See the top cut of ' + city; }
        sec.hidden = false;
      }).catch(() => { sec.hidden = true; });
      const near = document.getElementById('conversion-card');
      if (near) _whenNear(near, go); else go();
    },
    renderConversionGrid() { return motion.swap('#conversion-grid', () => this._renderConversionGrid(), '.cv-row'); },
    _renderConversionGrid() {
      const ui = MetaScope.ui;
      const all = ui.splitKnown(this.state.conversion || []).known;
      const grid = document.getElementById('conversion-grid');
      if (!grid) return;
      ui.stale(grid, false);
      const card = document.getElementById('conversion-card');
      if (card) card.hidden = false;
      this._paintTopLink();
      if (!all.length) {
        grid.innerHTML = this._noLists() ? ui.unpublishedState('Day 2 numbers appear here once lists are published.')
          : '<p class="muted cv-empty">No Day 2 results in this scope.</p>';
        return;
      }

      const pctOf = r => (r.players_d1 ? r.day2s / r.players_d1 * 100 : 0);
      const rows = all.slice().sort((a, b) => pctOf(b) - pctOf(a)).slice(0, 15);
      // The line: every listed deck's Day 2 finishes over its Day 1 players.
      const sum = k => rows.reduce((s, r) => s + (r[k] || 0), 0);
      const avg = sum('players_d1') ? sum('day2s') / sum('players_d1') * 100 : 0;
      const max = Math.max(30, Math.ceil(Math.max(...rows.map(pctOf)) / 10) * 10);
      const x = v => Math.max(0, Math.min(100, v / max * 100)).toFixed(1) + '%';
      const fix = v => (v == null ? '—' : v.toFixed(1));
      const tenth = v => Math.round(v * 10) / 10;
      // Colour says how far from the line, on the numbers as printed.
      const toneOf = r => {
        const gap = Math.round((tenth(pctOf(r)) - tenth(avg)) * 10) / 10;
        return Math.abs(gap) <= 1.5 ? 'even' : gap > 0 ? 'above' : 'below';
      };
      // The pattern says how sure: inside chance, or under 100 players.
      const chanceOf = r => r.players_d1 < 100 || Math.abs(pctOf(r) - avg) < 1.96 * Math.sqrt(avg * (100 - avg) / r.players_d1);

      // The matrix may already hold the same deck's art address.
      const art = {};
      ((this.state.matrix && this.state.matrix.archetypes) || []).forEach(a => { art[a.name] = a.card_image_url; });

      const item = (r, k) => {
        const name = ui.deckName(r);
        const pct = pctOf(r).toFixed(1), tone = toneOf(r), chance = chanceOf(r);
        const delta = r.delta_wr == null ? '' : (r.delta_wr > 0 ? '+' : r.delta_wr < 0 ? '\u2212' : '') + Math.abs(r.delta_wr).toFixed(1) + ' pts';
        const share = r.usage_share != null ? r.usage_share.toFixed(1) + '%' : '';
        const field = share ? share + ' of field' : '';
        const players = ui.num(r.players_d1) + ' players';
        const aria = name + ': ' + pct + '% reached Day 2, ' + ui.num(r.day2s) + ' of ' + players +
          (chance ? ', the gap to the average could be chance' : '') +
          (field ? ', ' + field : '') + '. Win rate ' + fix(r.d1_wr) + '% on Day 1, ' + fix(r.d2_wr) + '% on Day 2' +
          (delta ? ', change ' + delta : '') + '. Open deck.';
        {
          const img = '<img class="arch-thumb arch-thumb-ph face-img" width="245" height="342" alt="" loading="lazy"' +
            cardImageAttrs(r.card_hint || { card_name: r.archetype }, r.card_image_url || art[r.archetype]) + '>';
          return '<details class="row-l cv-face cv-face--' + tone + (chance ? ' cv-face--chance' : '') + (k >= 5 ? ' cv-row--more' : '') + '" data-art-colour="' + escapeHtml(r.archetype) + '"><summary class="item" aria-label="' + escapeHtml(aria) + '">' +
            '<span class="item-media art">' + img + '</span>' +
            '<span class="item-content"><span class="item-title">' + escapeHtml(name) + '</span>' +
              '<span class="bar bar--' + (tone === 'above' ? 'win' : tone === 'below' ? 'lose' : 'even') + '" aria-hidden="true"><i style="width:' + x(pctOf(r)) + '"></i><u style="left:' + x(avg) + '"></u></span></span>' +
            '<span class="item-actions"><span class="row-num">' + pct + '%</span><i class="row-chev" aria-hidden="true"></i></span></summary>' +
            '<div class="row-more"><dl class="row-facts"><div><dt>Reached Day 2</dt><dd>' + ui.num(r.day2s) + ' of ' + ui.num(r.players_d1) + '</dd></div>' +
              (field ? '<div><dt>Share of the field</dt><dd>' + share + '</dd></div>' : '') +
              '<div><dt>Win rate, Day 1 to Day 2</dt><dd>' + fix(r.d1_wr) + ' \u2192 ' + fix(r.d2_wr) + '%</dd></div></dl>' +
              '<a class="btn btn-secondary btn-lg btn-block" data-does="go" href="/decks/' + encodeURIComponent(r.archetype) + '" data-vt="deck">Open ' + escapeHtml(name) + '</a></div></details>';
        }
      };

      const KEY = 'Blue above average, orange below, grey within 1.5 points. Hatched: could be chance.'; // the same help on every screen
      // Five at rest; every deck stands in the full view. What explains (the line, the colours) is behind the i and in The numbers.
      grid.innerHTML = '<div class="cv-cols rows rows--l item-group">' + rows.slice(0, 5).map((r, k) => item(r, k)).join('') + '</div>' +
        '<p class="cv-note" hidden>Line: average of these ' + rows.length + ' decks, ' + avg.toFixed(1) + '%. ' + KEY + '</p>';
      fadeInImages(grid);
      ui.tickSays(grid.querySelector('.cv-cols'), 'average ' + avg.toFixed(0) + '%');
      const lead = rows[0], ttl = document.getElementById('conv-title-line'), why = document.getElementById('why-day2-line');
      if (ttl && lead) ttl.textContent = chanceOf(lead) ? 'Most decks reach Day 2 equally often' : Math.round(pctOf(lead)) + '% of ' + ui.deckName(lead) + ' players made Day 2';
      if (why) why.textContent = 'The line on each bar is the average of these ' + rows.length + ' decks, ' + avg.toFixed(1) + '%.';
    },
    openConversionModal() {
      const modal = document.getElementById('conversion-modal');
      if (!modal) return;
      // Sync modal mode with the current dashboard mode. The card holds only the
      // most played decks: the table asks for every deck.
      this.state.convModalMode = this.state.mode;
      this.state.convModalData = null;
      // Wire the Families / Versions seg-toggle.
      initSegToggle(document.getElementById('conv-modal-seg'), this.state.convModalMode, async (newMode) => {
        this.state.convModalMode = newMode;
        if (await this._loadConversionForModal(newMode)) this._filterConversionModalTable();
      });
      const table = document.getElementById('conversion-modal-table');
      const pick = document.getElementById('conversion-modal-sort');
      if (table && !table.dataset.sortableBound) {
        table.dataset.sortableBound = '1';
        this._convSort = { key: 'conv_pct', dir: 'desc', numeric: true };
        const th = table.querySelector('th[data-sort="conv_pct"]');
        if (th) { th.classList.add('sort-desc'); th.setAttribute('aria-sort', 'descending'); }
        makeSortable(table, (key, dir, numeric) => {
          this._convSort = { key, dir, numeric };
          if (pick) pick.value = key + ':' + dir;
          this._filterConversionModalTable();
        });
        // Phones have no seven heads to press: one select gives the same orders.
        if (pick) pick.addEventListener('change', () => {
          const [key, dir] = pick.value.split(':');
          this._convSort = { key, dir, numeric: key !== 'archetype' };
          table.querySelectorAll('thead th[data-sort]').forEach(o => {
            const on = o.dataset.sort === key;
            o.classList.remove('sort-asc', 'sort-desc');
            o.removeAttribute('aria-sort');
            if (on) { o.classList.add('sort-' + dir); o.setAttribute('aria-sort', dir === 'asc' ? 'ascending' : 'descending'); }
          });
          this._filterConversionModalTable();
        });
      }
      openModal(modal);
      this._viewAddress('day2');
      this._loadConversionForModal(this.state.convModalMode).then(ok => { if (ok) this._filterConversionModalTable(); });
    },
    async _loadConversionForModal(mode) {
      const gen = this._convGen = (this._convGen || 0) + 1;
      const tbody = document.getElementById('conversion-modal-rows');
      this.state.convModalData = null;
      if (tbody) tbody.innerHTML = MetaScope.ui.skeleton(8, 64);
      try {
        const div = getDivision();
        const mergeParam = mode === 'variant' ? 'variant' : 'family';
        const data = await api('/api/conversion?division=' + div + '&merge=' + mergeParam + '&all=1');
        if (gen !== this._convGen) return false;
        this.state.convModalData = data || [];
        return true;
      } catch (e) {
        if (gen !== this._convGen) return false;
        if (tbody) {
          tbody.innerHTML = '<div></div>';
          MetaScope.ui.errorState(tbody.firstElementChild, 'the Day 2 list', async () => {
            if (await this._loadConversionForModal(mode)) this._filterConversionModalTable();
          });
        }
        return false;
      }
    },
    _renderConversionModalTable(rows) {
      const host = document.getElementById('conversion-modal-rows');
      if (!host) return;
      const ui = MetaScope.ui;
      if (!rows.length) {
        const q = (document.getElementById('conversion-modal-search') || {}).value;
        host.innerHTML = this._emptyRows(q ? 'No deck matches ' + escapeHtml(q) : 'No Day 2 results yet');
        return;
      }
      const pct = v => (v != null ? v.toFixed(1) + '%' : '\u2014');
      const cols = [['players_d1', r => ui.num(r.players_d1)], ['day2s', r => ui.num(r.day2s)],
        ['conv_pct', r => (r.players_d1 ? (r.day2s / r.players_d1 * 100).toFixed(1) + '%' : '\u2014')], ['d1_wr', r => pct(r.d1_wr)], ['d2_wr', r => pct(r.d2_wr)],
        ['delta_wr', r => (r.delta_wr == null ? '\u2014' : (r.delta_wr > 0 ? '+' : r.delta_wr < 0 ? '\u2212' : '') + Math.abs(r.delta_wr).toFixed(1))]];
      const s = this._convSort || {}, on = !s.key || s.key === 'archetype' ? 'conv_pct' : s.key;
      host.innerHTML = rows.map(r => this._deckRow(r, cols, on, ui.num(r.day2s) + ' of ' + ui.num(r.players_d1) + ' players' + (r.thin ? ', few' : ''))).join('');
      fadeInImages(host);
    },
    _filterConversionModalTable() {
      // Still on its way: the grey rows stay.
      if (!this.state.convModalData) return;
      const data = MetaScope.ui.splitKnown(this.state.convModalData).known
        .map(r => Object.assign({}, r, { conv_pct: r.players_d1 ? r.day2s / r.players_d1 * 100 : null }));
      const box = document.getElementById('conversion-modal-search');
      const q = ((box && box.value) || '').trim();
      const rows = q ? data.filter(r => MetaScope.ui.matchesWords(r.archetype + ' ' + MetaScope.ui.deckName(r), q)) : data;
      const s = this._convSort || { key: 'conv_pct', dir: 'desc', numeric: true };
      const key = s.key === 'archetype' ? 'display_name' : s.key;
      motion.swap('#conversion-modal-rows', () => this._renderConversionModalTable(sortRows(rows, key, s.dir, s.numeric)), '.view-row', 'data-archetype');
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
          this._syncSort();
          this.renderArchetypeModal();
        });
        table.dataset.sortableBound = '1';
        // Phones hide some sort heads; the select sets the same order.
        const sel = document.getElementById('archetype-modal-sort');
        if (sel) sel.addEventListener('change', () => {
          const [key, dir] = sel.value.split(':');
          this.state.modalSortKey = key;
          this.state.modalSortDir = dir;
          this.state.modalSortNumeric = key !== 'archetype';
          this._syncSort();
          this.renderArchetypeModal();
        });
      }
      this._syncSort();
      openModal(modal);
      this._viewAddress('decks');
      this.refreshModalStats().then(ok => { if (ok) this.renderArchetypeModal(); });
    },
    // The head marks and the select always show the same order; an order the
    // select has no name for reads "Custom".
    _syncSort() {
      const key = this.state.modalSortKey, dir = this.state.modalSortDir;
      document.querySelectorAll('#archetype-modal-table thead th[data-sort]').forEach(th => {
        const on = th.dataset.sort === key;
        th.classList.toggle('sort-asc', on && dir === 'asc');
        th.classList.toggle('sort-desc', on && dir === 'desc');
        if (on) th.setAttribute('aria-sort', dir === 'asc' ? 'ascending' : 'descending'); else th.removeAttribute('aria-sort');
      });
      const sel = document.getElementById('archetype-modal-sort');
      if (sel) sel.value = Array.from(sel.options).some(o => o.value === key + ':' + dir) ? key + ':' + dir : 'custom';
    },
    async refreshModalStats() {
      const tbody = document.getElementById('archetype-modal-rows');
      const state = document.getElementById('archetype-modal-state');
      const gen = this._modalGen = (this._modalGen || 0) + 1;
      this.state.modalStats = [];
      if (state) state.innerHTML = '';
      if (tbody) tbody.innerHTML = MetaScope.ui.skeleton(8, 64);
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
        MetaScope.ui.errorState(state, 'the deck list', async () => {
          if (await this.refreshModalStats()) this.renderArchetypeModal();
        });
        return false;
      }
    },
    renderArchetypeModal() { return motion.swap('#archetype-modal-rows', () => this._renderArchetypeModal(), '.view-row', 'data-archetype'); },
    _renderArchetypeModal() {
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
      const tbody = document.getElementById('archetype-modal-rows');
      const cols = this._DECK_COLS(), on = this.state.modalSortKey === 'archetype' ? 'usage_share' : this.state.modalSortKey;
      const one = r => this._deckRow(r, cols, on, this._deckDesc(r));
      if (!head.length) tbody.innerHTML = this._emptyRows(q ? 'No deck matches ' + escapeHtml(q) : 'No decks here yet');
      else { tbody.innerHTML = head.map(one).join(''); fadeInImages(tbody); }
      const note = document.getElementById('archetype-modal-unknown');
      if (note) note.innerHTML = q ? '' : this._unknownNote(unknown);
      const tailHost = document.getElementById('archetype-modal-longtail');
      const tailTbody = document.getElementById('archetype-modal-tail-tbody');
      // A search never leaves long-tail rows from before under its results.
      tailTbody.hidden = true;
      tailTbody.innerHTML = '';
      tailHost.hidden = !tail.length;
      if (!tail.length) return;
      const label = tail.length + ' more decks';
      const btn = document.getElementById('archetype-modal-longtail-btn');
      btn.textContent = 'Show ' + label;
      btn.classList.remove('open');
      btn.setAttribute('aria-expanded', 'false');
      btn.onclick = () => {
        const nowOpen = tailTbody.hidden;
        tailTbody.hidden = !nowOpen;
        btn.classList.toggle('open', nowOpen);
        btn.setAttribute('aria-expanded', String(nowOpen));
        btn.textContent = nowOpen ? 'Show fewer' : 'Show ' + label;
      };
      tailTbody.innerHTML = tail.map(one).join('');
      fadeInImages(tailTbody);
    },
    // day: 1 or 2 when the server built the cards for that day.
    renderInsightsCarousel(insights, day) {
      const host = document.getElementById('insights-carousel');
      if (!host) return;
      this._cardArgs = [insights, day];
      // Up to 9 insights in the dashboard carousel.
      const items = (insights || []).slice(0, 9);
      if (!items.length) {
        host.innerHTML = this._noLists()
          ? MetaScope.ui.unpublishedState('Insights appear once lists are published.')
          : '<div class="state-card"><strong>No decks in this scope.</strong></div>';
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

      host.innerHTML = this._mineSlide() + items.map((i, idx) => {
        const WORD = { 'Best cut index, 30+ cuts': 'Top 32 for its size' };   // study/copy.json, words
        const badge    = escapeHtml(WORD[i.label] || i.label || TYPE_LABELS[i.type] || i.icon || '');
        const archName = i.archetype || '';
        const shown    = archName ? this._displayName(archName) : '';
        const tag      = archName ? ' data-archetype="' + escapeHtml(archName) + '"' : '';
        // Big number, its unit on a small line. Older servers send one string.
        const split = String(i.stat || '').match(/^([▲▼]?\s?[+−-]?[\d.,]+(?:x|%)?)\s*(.*)$/);
        const main = i.main || (split ? split[1].trim() : i.stat);
        const unit0 = i.unit || (split && split[2]) || UNIT[i.label] || '';
        const unit1 = unit0 === 'of the field' ? 'of all players' : /^its fair share of top/.test(unit0) ? unit0.replace(/^its fair share of top (\d+).*$/, 'the top $1 spots a deck this size usually gets') : unit0;   // said for an 11 year old; the number stays
        // A unit that belongs to the number ("pts") stands beside it; the rest says what the number is.
        const pts = /^pts\s+(.*)$/.exec(unit1), suffix = pts ? '<small class="ic-suffix"> pts</small>' : '', unit = pts ? pts[1] : unit1;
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
          '<div class="insight-face insight-face-front scene slide' + (idx === 0 ? ' is-lead' : '') + '">' +
          '<div class="insight-slide-bg scene-art" data-bg-idx="' + idx + '"></div>' +
          '<div class="insight-slide-overlay scene-ground"></div>' +
          '<div class="insight-slide-content">' +
          '<div class="ic-text scene-text">' +
            '<div class="ic-tags"><span class="ic-badge badge">' + badge + '</span>' + dayTag + '</div>' +
            (archName ? '<div class="ic-arch t-heading"><span class="t-clip">' + escapeHtml(shown) + '</span><i class="row-chev row-chev--go" aria-hidden="true"></i></div>' : '') +
            '<div class="ic-num"><span class="ic-stat t-number">' + escapeHtml(main) + suffix + '</span>' +
            (unit ? '<span class="ic-unit t-body">' + escapeHtml(unit) + '</span>' : '') + '</div>' +
          '</div>' +
          '</div>' +
          '</div>' +
          // BACK face: all the support facts and the way back. Open deck is on the front.
          '<div class="insight-face insight-face-back" inert>' +
          '<div class="insight-back-content">' +
          '<div class="ic-back-head">' + (archName ? '<span class="ic-arch-back deck-jump" role="link" tabindex="0" data-deck="' + escapeHtml(archName) + '">' + escapeHtml(shown) + '</span>' : '') +
            '<span class="ic-badge ic-badge-back">' + badge + '</span></div>' +
          (rows.length ? '<dl class="ic-facts">' + rows.map(c =>
            '<div class="ic-fact"><dt>' + escapeHtml(c[0]) + '</dt><dd>' + escapeHtml(c[1]) + '</dd></div>').join('') + '</dl>' : '') +
          extra +
          '<div class="ic-actions">' +
            (archName ? MetaScope.deck.actions(archName) : '') +
            '<button type="button" class="btn btn-secondary btn-lg ic-unflip">Back</button>' +
          '</div>' +
          '</div>' +
          '</div>' +
          '</div>' +  // .insight-slide-inner
          '<div class="slide-acts">' +
            '<button type="button" class="btn btn-secondary btn-xl ic-flip" data-does="why" aria-label="' + (idx === 0 ? 'Why it leads' : 'Why this deck') + ': ' + badge + ', ' + escapeHtml(shown) + '">' + (idx === 0 ? 'Why it leads' : 'Why this deck') + '</button>' +
            (archName ? '<a class="btn btn-primary btn-xl insight-open" href="/decks/' + encodeURIComponent(archName) + '" data-vt="deck" data-does="go">Open deck</a>' : '') +
          '</div>' +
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
            const next = on ? back.querySelector('button') : slide.querySelector('.ic-flip');
            if (next) next.focus({ preventScroll: true });
          }
        };
        slide.addEventListener('click', e => {
          if (e.target.closest('a') || slide.classList.contains('no-back')) return;
          // The whole scene opens the deck; Why turns the card, Back or a tap on the back turns it again.
          const open = slide.querySelector('a.insight-open');
          if (open && e.target.closest('.insight-face-front') && !slide.classList.contains('is-flipped')) { open.click(); return; }
          flip(!slide.classList.contains('is-flipped'), e.detail === 0);
        });
        slide.addEventListener('keydown', e => {
          if (e.key === 'Escape' && slide.classList.contains('is-flipped')) flip(false, true);
        });
      });

      this._wireCarouselControls(host, host.querySelectorAll('.insight-slide').length);
      this._pinInvite(host);
      this._paintMine();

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
        const first = !idx && !MetaScope.mine.pin();   // else my deck's card leads
        if (suppliedUrl) {
          if (first) _preferPicture(_artFile(suppliedUrl, _scenePx()));
          const put = () => fillArt(bgEl, _artFile(suppliedUrl, _scenePx()));
          // The next slides wait until the page has what it shows first.
          if (idx) _afterFirst(put); else put();
          bgEl.classList.remove('img-loading');
          bgEl.classList.add('loaded');
        }
        // Use the server-pre-resolved URL when available; fall back to client-side fetch.
        const load = () => loadCardImage(
          item.card_hint || { card_name: item.archetype },
          suppliedUrl,
          first ? { priority: 'high', px: _scenePx() } : { px: _scenePx() }
        );
        (idx && suppliedUrl ? new Promise(go => _afterFirst(go)).then(load) : load()).then(result => {
          if (renderToken !== this._imageRenderToken || !bgEl.isConnected) return;
          const url = result.url;
          bgEl.classList.remove('img-loading');
          if (url) {
            const file = result.file || url;
            fillArt(bgEl, file);
            // loadCardImage already probes the URL before resolving. Reveal
            // the verified art immediately instead of waiting for a second
            // detached Image load event, which can leave the carousel at
            // opacity: 0 on mobile WebKit.
            bgEl.classList.add('loaded');
            const img = new Image();
            img.onerror = () => {
              bgEl.classList.remove('loaded');
              bgEl.classList.add('fallback-' + item.type);
              bgEl.innerHTML = artPlaceholderHtml(item.archetype, item.card_category || null);
            };
            img.src = file;
          } else {
            bgEl.classList.add('fallback-' + item.type);
            bgEl.innerHTML = artPlaceholderHtml(item.archetype, item.card_category || null);
          }
        });
      });
    },

    // ---- My deck: the first card, and a chip on every field row ----
    _initMine() {
      const mine = MetaScope.mine, host = document.getElementById('insights-carousel');
      this._cardShapes = (this._skel || {})['#insights-carousel'] || '';
      mine.on(() => { this._paintMine(); if (this.state.stats.length) this.renderBarList(); });
      mine.watch(() => {
        this._mineShapes();
        if (this._cardArgs && host && host.querySelector('[data-slide-idx]')) this.renderInsightsCarousel(...this._cardArgs);
        else if (host) { host.innerHTML = this._skel['#insights-carousel']; this._paintMine(); this._pinInvite(); }
        motion.land(host);
        if (this.state.stats.length) { this.renderTable(); this.renderBarList(); }
        mine.ask();
      });
      // The card stands before the first request: its buttons need no number.
      this._mineShapes();
      // Another scope is not settled yet: the first block that lands asks then.
      if (mine.pin() && host) { host.innerHTML = this._skel['#insights-carousel']; this._paintMine(true); }
      if (this._isDefaultScope()) mine.ask();
      if (mine.pin()) this._warmDeckPage();
    },
    // "Who am I facing?" goes to the deck page: its styles are fetched ahead.
    _warmDeckPage() {
      const own = document.querySelector('link[href*="page-dashboard.css"]');
      if (!own) return;
      ['page-deck', 'page-deck-build', 'page-deck-cards', 'page-matchups'].forEach(name => {
        const link = document.createElement('link');
        link.rel = 'prefetch';
        link.href = own.getAttribute('href').replace('page-dashboard.css', name + '.css');
        document.head.appendChild(link);
      });
    },
    // The grey row the page goes back to holds my card where it will stand.
    _mineShapes() {
      if (!this._skel) return;
      const card = this._mineSlide();
      this._skel['#insights-carousel'] = card ? card + this._cardShapes.replace(/<div class="insight-slide insight-slide--skeleton"><\/div>/, '') : this._cardShapes;
    },
    _mineSlide() {
      const pin = MetaScope.mine.pin();
      if (!pin) return '';
      const href = '/decks/' + encodeURIComponent(pin.archetype), name = escapeHtml(pin.name);
      return '<div class="insight-slide mine-card no-back" data-mine="' + escapeHtml(pin.archetype) + '">' +
        '<div class="insight-slide-inner">' +
        '<div class="insight-face insight-face-front scene slide">' +
          '<div class="insight-slide-bg scene-art mine-art"></div><div class="insight-slide-overlay scene-ground"></div>' +
          '<div class="insight-slide-content">' +
            '<div class="ic-tags"><span class="ic-badge">My deck</span></div>' +
            '<button type="button" class="iconbtn iconbtn--sm ic-flip mine-i" hidden aria-label="Details: my deck, ' + name + '"><svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="6.5"/><path d="M8 7.5v3.5M8 5v.01"/></svg></button>' +
            '<div class="ic-text"><div class="mine-num"></div><div class="ic-arch">' + name + '</div></div>' +
            '<div class="mine-barbox"></div>' +
            '<div class="ic-actions ds-actions">' +
              '<a class="btn insight-open mine-facing" href="' + href + '?open=matchups">Who am I facing?</a>' +
              '<a class="btn insight-open mine-deck" href="' + href + '">Open deck</a>' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div class="insight-face insight-face-back" inert><div class="insight-back-content">' +
          '<div class="ic-back-head"><span class="ic-arch-back">' + name + '</span><button type="button" class="btn btn-sm ic-unflip">Back</button></div>' +
          '<div class="mine-lists"></div>' +
        '</div></div>' +
        '</div></div>';
    },
    // Numbers and picture go into the card that is there.
    _paintMine(early) {
      const slide = document.querySelector('#insights-carousel .mine-card');
      if (!slide) return;
      const mine = MetaScope.mine, pin = mine.pin(), d = mine.get();
      if (!pin) return;
      const q = s => slide.querySelector(s);
      const name = (d && d.display_name) || pin.name;
      q('.ic-arch').textContent = name;
      q('.ic-arch-back').textContent = name;
      this._mineArt(q('.mine-art'), d, name);
      const day = d && mine.day(d), lists = day && !day.thin;
      q('.mine-num').innerHTML = !day ? '' : day.thin ? '<p class="mine-thin">' + escapeHtml(mine.thinLine()) + '</p>'
        : '<div class="ic-stat">' + day.wins + ' wins</div><div class="ic-unit">in ' + day.rounds + ' rounds' +
          (day.likely ? (day.rough ? '. Rough: most runs ' : ', most runs ') + day.likely : '') + '</div>';
      // The projection covers every day, also under a day filter.
      const tags = q('.ic-tags'), all = tags.querySelector('.ic-days');
      if (lists && MetaScope.getDay() !== 'all') { if (!all) tags.insertAdjacentHTML('beforeend', '<span class="ic-days">All days</span>'); }
      else if (all) all.remove();
      q('.mine-barbox').innerHTML = lists ? mine.bar(day) : '';
      q('.mine-lists').innerHTML = lists ? this._mineLists(d) : '';
      q('.mine-i').hidden = !lists;
      slide.classList.toggle('no-back', !lists);
      if (!lists && slide.classList.contains('is-flipped')) {
        slide.classList.remove('is-flipped');
        q('.insight-face-front').inert = false; q('.insight-face-back').inert = true;
      }
      if (!early) mine.ask();
    },
    _mineArt(el, d, name) {
      const mine = MetaScope.mine, pin = mine.pin();
      const row = this.state.stats.find(r => r.archetype === pin.archetype);
      const a = (d && (d.card_hint || d.card_image_url) && d) || mine.art() || row || null;
      // Without a known card there is nothing to look for yet.
      if (!el || !a) return;
      const want = JSON.stringify([a.card_hint, a.card_image_url]);
      if (el.dataset.art === want) return;
      el.dataset.art = want;
      const put = url => { fillArt(el, url); el.classList.add('loaded'); };
      const px = _scenePx();
      if (a.card_image_url) { const file = _artFile(a.card_image_url, px); _preferPicture(file); put(file); }
      loadCardImage(a.card_hint || { card_name: name }, a.card_image_url || null, { priority: 'high', px }).then(result => {
        if (el.dataset.art === want && result.url) put(result.file || result.url);
      });
    },
    // The back: where the rounds you expect cost you most, and where they pay.
    // Named by the server's one rule (deck_signals.matchup_calls), as on the deck page.
    _mineLists(d) {
      const rounds = d.projection.rounds, sg = MetaScope.mine.signals(d);
      const part = (title, cls, rows) => {
        const top = (rows || []).filter(r => r.clear && !MetaScope.ui.isUnknown(r.opponent)).slice(0, 3);
        return '<p class="mine-list-head ' + cls + '">' + title + '</p><ul class="mine-list">' + (top.length ? top.map(r => {
          const f = r.expected_faces != null ? Number(r.expected_faces) : Number(r.opp_share || 0) * rounds / 100;
          const said = MetaScope.ui.faces(f).replace('~', '');
          return '<li><span>' + escapeHtml(r.display_name || r.opponent) + '</span><em>' + said + (said === '1.0' ? ' round' : ' rounds') +
            ', ' + Number(r.win_rate).toFixed(0) + '%</em></li>';
        }).join('') : '<li><span class="mine-none">No clear one yet</span></li>') + '</ul>';
      };
      return part('Watch for', 'is-watch', sg.unfavorable) + part('Good news', 'is-good', sg.favorable);
    },
    // Without a pin one quiet line says how to get one.
    _pinInvite() {
      const has = !!MetaScope.mine.pin();
      document.querySelectorAll('.pin-invite').forEach(e => motion.fold(e, !has));
    },
    // My win rate against each field row. null: no pin, so no column.
    _youRates() {
      const mine = MetaScope.mine, pin = mine.pin();
      if (!pin) return null;
      mine.ask();
      const day = MetaScope.getDay() !== 'all', d = !day && mine.get(), map = {};
      if (d) {
        const sg = (this.state.mode === 'family' && d.signals_family) || d.signals || {};
        (sg.all || []).forEach(c => { map[c.opponent] = c; });
      }
      return { name: (d && d.display_name) || pin.name, map, day, ready: !!d };
    },
    _youChip(c, you) {
      if (!you.ready) return { html: '<span class="mine-chip is-wait" aria-hidden="true"></span>', say: '' };
      if (c && c.mirror) return { html: '<span class="mine-chip is-none" title="Mirror match">\u2013</span>', say: '' };
      // The matrix rule: colour from 20 games, outlined under 100.
      if (!c || c.games < 20 || c.win_rate == null) return { html: '<span class="mine-chip is-none" title="Under 20 games">few</span>', say: ', too few games for your rate' };
      const thin = c.games < MetaScope.ui.THIN_GAMES, rate = Number(c.win_rate).toFixed(0) + '%';
      const say = 'your ' + you.name + ' wins ' + rate + ' against it, ' + MetaScope.ui.num(c.games) + ' games';
      return { html: '<span class="mine-chip mx-' + MetaScope.ui.step(c.win_rate) + (thin ? ' is-thin' : '') + '" title="' + escapeHtml(say) + '">' + rate + '</span>', say: ', ' + say };
    },
    // The column's head and the one line that says what it holds.
    _youFrame(you) {
      const list = document.querySelector('.field-list'), move = document.getElementById('field-move');
      if (!list || !move) return;
      const column = !!you && !you.day;
      list.classList.toggle('has-you', column);
      list.querySelectorAll('.field-head').forEach(head => {
        let cell = head.querySelector('.field-you');
        if (column && !cell) head.lastElementChild.insertAdjacentHTML('beforebegin', '<span class="field-you">You</span>');
        else if (!column && cell) cell.remove();
      });
      let key = list.querySelector('.mine-key');
      if (you && !key) { key = document.createElement('p'); key.className = 'mine-key'; move.before(key); }
      if (!you && key) key.remove();
      if (you) key.textContent = you.day ? 'Your matchup rates cover all days. Choose All days to see them.'
        : 'You: ' + you.name + '\u2019s win rate. Outlined: under 100 games.';
    },

    // Pokémon TCG API image cache — avoids re-fetching on division/tournament switches.
    _cardImageCache: {},

    async _fetchCardImage(archetype, type, cardHint) {
      return (await loadCardImage(
        cardHint || { card_name: archetype },
        null
      )).url;
    },
    // No cards: no position marks and no arrows.
    _clearMarks() {
      if (this._cardWatch) this._cardWatch.disconnect();
      if (this._cardSize) this._cardSize.disconnect();
      const dots = document.getElementById('insights-dots'), count = document.getElementById('insights-count');
      if (dots) dots.innerHTML = '';
      if (count) count.textContent = '';
      const card = document.querySelector('.insights-carousel-card');
      if (card) card.classList.remove('has-more');
    },
    // The row of cards scrolls natively. Marks and count follow the scroll, and
    // arrows and marks show only while some card is out of view.
    _wireCarouselControls(host, total) {
      this._clearMarks();
      host.scrollLeft = 0;
      if (!total) return;
      const card = host.closest('.insights-carousel-card'), slides = Array.from(host.querySelectorAll('.insight-slide'));
      const dots = document.getElementById('insights-dots'), count = document.getElementById('insights-count');
      slides.forEach((slide, i) => {
        slide.setAttribute('role', 'group');
        slide.setAttribute('aria-label', (i + 1) + ' of ' + total);
      });
      const seen = slides.map(() => 0);
      let stops = 1, at = 0;
      const mark = () => {
        // The first card wholly in view; between two, the one showing most.
        let i = seen.findIndex(v => v >= 0.95);
        if (i < 0) i = seen.indexOf(Math.max(...seen));
        at = Math.max(0, Math.min(stops - 1, i));
        if (count) count.textContent = (at + 1) + ' of ' + stops;
        if (dots) dots.querySelectorAll('.seg-item').forEach((d, k) => d.setAttribute('aria-pressed', String(k === at)));
      };
      const size = () => {
        const step = slides.length > 1 ? slides[1].offsetLeft - slides[0].offsetLeft : host.clientWidth;
        const full = Math.max(1, Math.floor((host.clientWidth + 25) / (step || 1)));
        const next = Math.max(1, total - full + 1);
        if (card) card.classList.toggle('has-more', host.scrollWidth - host.clientWidth > 4);
        if (dots && dots.children.length !== total) {
          // One word per insight, taken from its own label.
          const SHORT = { 'Top 32 for its size': 'Top results', 'Off meta watch': 'Off meta' };
          dots.innerHTML = total < 2 ? '' : slides.map((sl, k) => {
            const b = sl.querySelector('.ic-badge'), w = b ? b.textContent.trim() : 'Insight ' + (k + 1);
            return '<button class="seg-item" type="button" data-does="pick" data-acts-on="group:slides" data-idx="' + k + '" aria-pressed="' + (k === at) + '">' + escapeHtml(SHORT[w] || w) + '</button>';
          }).join('');
        }
        stops = next;
        mark();
      };
      const go = k => {
        if (k < 0) k = slides.length - 1;
        if (k >= slides.length) k = 0;
        host.scrollTo({ left: slides[k].offsetLeft - slides[0].offsetLeft, behavior: motion.still && motion.still() ? 'auto' : 'smooth' });
      };
      // A dot goes to its card. The rest of the mark, the count included, is the
      // same 44 px target for "next".
      const marks = dots && dots.parentNode;
      if (marks) marks.onclick = e => { const d = e.target.closest('.seg-item'); if (d) go(Number(d.dataset.idx) || 0); };
      const prev = document.getElementById('insights-prev'), next = document.getElementById('insights-next');
      // Wide: the lead and two tiles fit. The arrows bring the next insight forward as the lead; they wrap by themselves.
      const wide = window.matchMedia('(min-width: 1024px)');
      const steps = () => { if (card) card.classList.toggle('has-steps', wide.matches && total > 3); };
      const turn = d => {
        if (!wide.matches) return go(at + d);
        const move = () => { if (d > 0) host.appendChild(host.firstElementChild); else host.prepend(host.lastElementChild); };
        if (motion.flip) motion.flip(host, move, '.insight-slide'); else move();
        const lead = host.firstElementChild, name = lead && lead.querySelector('.ic-arch');
        if (count && name) count.textContent = name.textContent.trim();
      };
      if (prev) prev.onclick = () => turn(-1);
      if (next) next.onclick = () => turn(1);
      steps();
      if (!this._stepsBound) { this._stepsBound = true; wide.addEventListener('change', () => { const c = document.querySelector('.insights-carousel-card'); if (c) c.classList.toggle('has-steps', wide.matches && c.querySelectorAll('.insight-slide').length > 3); }); }
      if (window.IntersectionObserver) {
        this._cardWatch = new IntersectionObserver(list => {
          list.forEach(e => { seen[slides.indexOf(e.target)] = e.intersectionRatio; });
          mark();
        }, { root: host, threshold: [0, 0.25, 0.5, 0.75, 0.95, 1] });
        slides.forEach(slide => this._cardWatch.observe(slide));
      }
      if (window.ResizeObserver) {
        this._cardSize = new ResizeObserver(size);
        this._cardSize.observe(host);
      }
      size();
    },
    // A pair from the grid: the side panel that leaves the page live, a sheet on
    // a narrow screen. #matchup-modal stays in the page, unused.
    openMatchupModal(a1, a2, opener) {
      const list = (this.state.matrix || {}).archetypes || [];
      const i = list.findIndex(a => a.name === a1), j = list.findIndex(a => a.name === a2);
      if (i >= 0 && j >= 0) this._openPairSheet(i, j, opener);
    }
  };
  /* @end */

  // ---------- My deck, everywhere ----------
  // The pinned deck's own answers in the page's scope. It asks what its deck page
  // asks, so the two agree to the digit. The answer holds every opponent; the
  // short round answer holds only the twelve most met.
  MetaScope.mine = {
    _data: null,     // { key, detail }
    _asked: '',
    _subs: [],
    pin() { return MetaScope.ui.myDeck.get(); },
    scope() {
      const st = MetaScope.state;
      return getDivision() + '|' + (st.tournamentIds.size ? Array.from(st.tournamentIds).join(',') : st.last6w ? 'last6w' : '');
    },
    key() { const pin = this.pin(); return pin ? pin.archetype + '|' + this.scope() : ''; },
    // The answer for the deck and scope on screen, or null. Never another one's.
    get() { return this._data && this._data.key === this.key() ? this._data.detail : null; },
    on(fn) { this._subs.push(fn); },
    // Calls fn when the pin differs from the one the page was drawn with: here,
    // in another tab, or on the way back to a page kept by the browser.
    watch(fn) {
      let was = (this.pin() || {}).archetype || '';
      const look = () => {
        const now = (this.pin() || {}).archetype || '';
        if (now === was) return;
        was = now;
        fn();
      };
      document.addEventListener('md:mydeck', look);
      window.addEventListener('pageshow', e => { if (e.persisted) look(); });
      window.addEventListener('storage', e => { if (e.key === MetaScope.ui.myDeck._k) look(); });
    },
    fetch(division, signal) {
      return api('/api/decks/' + encodeURIComponent(this.pin().archetype) + '?roster=0&division=' + division, { timeoutMs: 45000, signal });
    },
    // Quiet: without an answer the card keeps its picture, name and buttons.
    async ask(again) {
      const key = this.key();
      if (!key || (!again && this._asked === key)) return;
      this._asked = key;
      const loads = MetaScope.loads, signal = batch('mine');
      try {
        const detail = await this.fetch(getDivision(), signal);
        if (this._asked !== key || this.key() !== key) return;
        loads.done('mine');
        this._data = { key, detail };
        this._keepArt(detail);
        this._subs.forEach(fn => fn());
      } catch (e) {
        if (this._asked !== key || signal.aborted) return; // a newer ask answers for it
        this._asked = '';
        loads.fail('mine', e, { keep: true, retry: () => this.ask(true) });
      }
    },
    // The picture is there on the next visit before any number is.
    _keepArt(d) {
      try {
        if (d.card_hint || d.card_image_url) localStorage.setItem('mdMyDeckArt', JSON.stringify({ archetype: this.pin().archetype, card_hint: d.card_hint, card_image_url: d.card_image_url }));
      } catch (e) { /* private mode */ }
    },
    art() {
      const pin = this.pin();
      try {
        const a = JSON.parse(localStorage.getItem('mdMyDeckArt'));
        return a && pin && a.archetype === pin.archetype ? a : null;
      } catch (e) { return null; }
    },
    // Families or versions, as last chosen on a deck page.
    signals(d) {
      let grain = '';
      try { grain = localStorage.getItem('mdMatchupGrain'); } catch (e) { /* private mode */ }
      return (grain !== 'variant' && d.signals_family) || d.signals || {};
    },
    _matchups(d) {
      return (this.signals(d).all || []).filter(r => !MetaScope.ui.isUnknown(r.opponent));
    },
    // The deck page's Your 9 rounds, in four parts: loses, even, wins, few games.
    // `thin`: the deck page would not project either.
    day(d) {
      const p = d && d.projection, rounds = p ? p.rounds : Number(((d || {}).rounds || {})['1']) || 9;
      const parts = { unfavorable: 0, even: 0, favorable: 0, guess: 0 };
      let met = 0, called = false;
      if (p && (d.summary || {}).player_count) {
        this._matchups(d).forEach(r => {
          const f = r.expected_faces != null ? Number(r.expected_faces) : Number(r.opp_share || 0) * rounds / 100;
          if (!(f > 0)) return;
          met += f;
          const k = r.mirror ? 'even' : r.eligible ? r.bucket : 'guess';
          parts[k] += f;
          if (!r.mirror && k !== 'guess') called = true;
        });
        if (rounds - met > 0.05) parts.guess += rounds - met;
      }
      if (!called) return { thin: true, rounds, parts };
      const likely = p.likely_low == null ? '' : p.likely_low === p.likely_high ? String(p.likely_low) : p.likely_low + ' to ' + p.likely_high;
      return { thin: false, rounds, parts, likely, wins: p.expected_wins.toFixed(1), rough: p.coverage != null && p.coverage < 70 };
    },
    thinLine() { return 'Too few games in ' + _scopeWord() + ' to project'; },
    bar(day) {
      const words = { unfavorable: 'against decks you lose to', even: 'even', favorable: 'against decks you beat', guess: 'with too few games to call' };
      const keys = Object.keys(words).filter(k => day.parts[k] >= 0.05);
      const total = keys.reduce((n, k) => n + day.parts[k], 0) || 1;
      const label = 'Of ' + day.rounds + ' rounds: ' + keys.map(k => day.parts[k].toFixed(1) + ' ' + words[k]).join(', ') + '.';
      return '<span class="mine-bar" role="img" aria-label="' + label + '" title="' + label + '">' +
        keys.map(k => '<i class="mine-seg mine-seg--' + k + '" style="width:' + (day.parts[k] / total * 100).toFixed(2) + '%"></i>').join('') + '</span>';
    },
  };

  // ---------- Decks list page ----------
  const _BAND_LABELS = { S: 'S', A: 'A', B: 'B', C: 'C', D: 'D' };
  // No letter means fewer than 15 top 32 spots, so say how many there were.
  function bandChipHtml(band, slots) {
    if (band) return '<span class="band-slot"><span class="band-chip band-' + band + '">' + (_BAND_LABELS[band] || band) + '</span></span>';
    const n = slots == null ? NaN : Number(slots);
    const text = isFinite(n) ? n + (n === 1 ? ' cut' : ' cuts') : 'few cuts';
    return '<span class="band-slot"><span class="band-chip band-thin" title="Too few top 32 spots for a letter">' + text + '</span></span>';
  }
  function trendArrowHtml(dir) {
    if (dir === 'up') return '<span class="trend-up" role="img" aria-label="rising">\u25B2</span>';
    if (dir === 'down') return '<span class="trend-down" role="img" aria-label="falling">\u25BC</span>';
    if (dir === 'none') return '<span class="trend-flat">no trend yet</span>';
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

  /* @part decks */
  const _DECKS_LAST_KEY = 'mdLastDecks';   // last good answers, default scope only
  const _DECKS_VIEW_KEY = 'mdDecksView';   // chips, sort, search, scroll
  const _DECKS_PARAMS = ['q', 'chip', 'sort', 'dir', 'view', 'tail'];
  // Sort key: [label in the phone select, first direction]
  // Sort key: [label in the list of sorts, first direction, head over the number (wide), short label when picked]
  const _DECK_SORTS = {
    usage_share: ['Share of players', 'desc', 'Share of players', 'Share'], win_rate: ['Win rate', 'desc', 'Win rate', 'Win rate'],
    field_rate: ['Expected win rate', 'desc', 'Expected win rate', 'Expected'], cut_index: ['Top 32 for its size', 'desc', 'Top 32 for its size', 'Top 32'],
    player_count: ['Players', 'desc', 'Players', 'Players'], day2_conversion: ['Made Day 2', 'desc', 'Made Day 2', 'Day 2'],
    avg_placing: ['Best average finish', 'asc', 'Average finish', 'Finish'], consistency_score: ['Steady results', 'desc', 'Steady results', 'Steady'],
    trend_delta: ['Change in share', 'desc', 'Change, points', 'Change'], archetype: ['Name', 'asc', 'Share of players', 'Name'],
    my_rate: ['My deck\u2019s win rate, worst first', 'asc', 'My deck wins', 'My deck'],
    my_met: ['Rounds you meet them', 'desc', 'My deck wins', 'Rounds'],
  };
  const _HEAD_ROWS = 10;                   // rows at rest; then 25 more at a press
  // A rate from a handful of games is not a rank: these sorts put such decks last.
  const _RATE_SORTS = ['win_rate', 'day2_conversion', 'avg_placing', 'consistency_score', 'cut_index', 'field_rate'];
  // Sorted by one of these, the phone row leads with it. The head over the column says which.
  const _MINE_CHIPS = ['good', 'bad'];    // only with a pinned deck
  const _LEAD_HEADS = { my_met: 'You win', player_count: 'Players', field_rate: 'Vs field', day2_conversion: 'Day 2',
    avg_placing: 'Avg', consistency_score: 'Consist.', trend_delta: 'Change', my_rate: 'My deck' };
  const _TAIL_STEP = 25;
  const _FIELD_TIP = 'Win rate weighted by the decks you are likely to face.';

  MetaScope.decksList = {
    state: {
      stats: [], unknown: [], sortKey: 'usage_share', sortDir: 'desc', sortNumeric: true,
      mode: 'family', search: '', chip: 'all', tail: 0, yours: null, picks: [],
    },
    _loadGen: 0,
    async init() {
      const helpBtn = document.getElementById('decks-help');
      if (helpBtn) helpBtn.addEventListener('click', () => MetaScope.sheet.open('decks-help-sheet', helpBtn));
      const filt = document.getElementById('decks-filters');
      if (filt) filt.addEventListener('click', () => MetaScope.sheet.open('decks-filter-sheet', filt));
      this._skel = document.getElementById('decks-table').innerHTML;
      const kept = MetaScope.views.start({ show: () => this._comeBack() });
      const restoreY = this._restoreView(kept);
      this._saveView(restoreY);
      this._bindChips();
      this._bindControls();
      this._initMine();
      this._initQuick(); // two decks side by side, the map
      this._paintSaved();
      await initDivisionTabs(() => this.load());
      document.querySelectorAll('.seg-toggle[data-decks-mode]').forEach(seg => initSegToggle(seg, this.state.mode, newMode => MetaScope.views.step(() => {
        this.state.mode = newMode; this._saveView(); this._paintMode();
        this._modeStep = true;
        this.load().then(() => { this._modeStep = false; });
      })));
      this._paintMode();
      document.addEventListener('md:mydeck', () => this._loadYours());
      document.addEventListener('md:coverage', () => this._renderUnknown());
      // Wide and narrow draw the row differently: one number, or two with the picked deck beside the list.
      this._wide = this._isWide();
      window.addEventListener('resize', () => { const w = this._isWide(); if (w !== this._wide) { this._wide = w; this.renderTable(); } });
      window.addEventListener('pagehide', () => this._saveView(window.scrollY));
      await this.load();
      MetaScope.views.land(kept ? undefined : restoreY || null);
    },
    _isWide() { return window.matchMedia('(min-width: 1024px)').matches; },
    // Decks or Versions: both switches (bar and sheet) say the same.
    _paintMode() {
      document.querySelectorAll('.seg-toggle[data-decks-mode] .seg-btn').forEach(b => {
        const on = b.dataset.mode === this.state.mode;
        b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', String(on));
      });
    },
    // Back or Forward: the rows are here, only the view of them changes.
    _comeBack() {
      const mode = this.state.mode;
      this._readView(new URL(window.location.href).searchParams);
      if (this.state.mode === mode) { this._saveView(); this.renderTable(); return null; }
      document.querySelectorAll('.seg-toggle[data-decks-mode] .seg-btn').forEach(b => b.classList.toggle('is-active', b.dataset.mode === this.state.mode));
      this._saveView();
      return this.load();
    },

    // ---- view state: in the address, and remembered for the way back
    _restoreView(kept) {
      let saved = {};
      try { saved = JSON.parse(sessionStorage.getItem(_DECKS_VIEW_KEY)) || {}; } catch (e) { /* ignore */ }
      const p = new URL(window.location.href).searchParams;
      // The address is the view. The Decks tab has none, so it opens fresh.
      this._readView(p);
      if (kept) return kept.y;
      let fromDeck = false;
      try { fromDeck = new URL(document.referrer).pathname.indexOf('/decks/') === 0; } catch (e) { /* ignore */ }
      // "All decks" on a deck page leads back to the row, when the list is the one that was left.
      return fromDeck && p.has('chip') && (saved.qs || '') === this._viewParams().toString() ? (saved.y || 0) : 0;
    },
    _readView(p) {
      const s = this.state;
      s.search = (p.get('q') || '').trim().toLowerCase();
      s.chip = ['rising', 'falling', 'under2'].concat(MetaScope.ui.myDeck.get() ? _MINE_CHIPS : []).indexOf(p.get('chip')) >= 0 ? p.get('chip') : 'all';
      const chipSort = this._chipSort(s.chip);
      s.sortKey = _DECK_SORTS[p.get('sort')] ? p.get('sort') : chipSort[0];
      s.sortDir = p.get('dir') === 'asc' || p.get('dir') === 'desc' ? p.get('dir')
        : (p.get('sort') ? _DECK_SORTS[s.sortKey][1] : chipSort[1]);
      s.sortNumeric = s.sortKey !== 'archetype';
      if ((s.sortKey === 'my_rate' && !MetaScope.ui.myDeck.get()) || (s.sortKey === 'my_met' && _MINE_CHIPS.indexOf(s.chip) < 0)) { s.sortKey = chipSort[0]; s.sortDir = chipSort[1]; }
      s.mode = p.get('view') === 'variants' ? 'variant' : 'family';
      const tail = parseInt(p.get('tail'), 10) || 0;
      s.tail = p.get('tail') === 'all' ? Infinity : tail === 1 ? _TAIL_STEP : Math.max(0, tail); // tail=1 is an old link
      const input = document.getElementById('decks-search');
      if (input) input.value = s.search;
    },
    _viewParams() {
      const s = this.state, p = new URLSearchParams(), base = this._chipSort(s.chip);
      if (s.search) p.set('q', s.search);
      if (s.chip !== 'all') p.set('chip', s.chip);
      if (s.sortKey !== base[0] || s.sortDir !== base[1]) { p.set('sort', s.sortKey); p.set('dir', s.sortDir); }
      if (s.mode === 'variant') p.set('view', 'variants');
      if (s.tail) p.set('tail', s.tail === Infinity ? 'all' : String(s.tail));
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
        falling: ['trend_delta', 'asc'], under2: ['cut_index', 'desc'],
        good: ['my_met', 'desc'], bad: ['my_met', 'desc'] }[chip] || ['usage_share', 'desc'];
    },
    _setSort(key, dir) {
      this.state.sortKey = key;
      this.state.sortDir = dir || _DECK_SORTS[key][1];
      this.state.sortNumeric = key !== 'archetype';
      this._saveView();
      this.renderTable();
    },
    _bindChips() {
      // The same choices stand twice: as rows in the Filters sheet (phone) and as tags in the bar (wide).
      document.addEventListener('click', (e) => {
        const b = e.target.closest && e.target.closest('[data-decks-chips] [data-chip]');
        if (!b || b.dataset.chip === this.state.chip) return;
        MetaScope.views.step(() => {
          this.state.chip = b.dataset.chip;
          const sort = this._chipSort(this.state.chip);
          this._setSort(sort[0], sort[1]);
        });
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
      // One control, one order. The last choice turns the order round.
      if (sel) sel.addEventListener('change', () => {
        if (sel.value === '_turn') this._setSort(this.state.sortKey, this.state.sortDir === 'asc' ? 'desc' : 'asc');
        else this._setSort(sel.value);
      });
      const more = document.getElementById('decks-longtail-btn');
      const every = document.getElementById('decks-longtail-all');
      const hide = document.getElementById('decks-longtail-hide');
      const grow = to => {
        this.state.tail = to;
        this._saveView();
        this.renderTable();
        // The pressed button may be gone: the focus goes to the next one that is there.
        const at = [more, every, hide].find(b => b && !b.hidden);
        if (at && !document.activeElement.offsetParent) at.focus({ preventScroll: true });
      };
      if (more) more.addEventListener('click', () => grow(this.state.tail + _TAIL_STEP));
      if (every) every.addEventListener('click', () => grow(Infinity));
      if (hide) hide.addEventListener('click', () => {
        this.state.tail = 0;
        this._saveView();
        this.renderTable();
        const first = more.hidden ? every : more;
        first.focus({ preventScroll: true });
        first.scrollIntoView({ block: 'nearest' });
      });
      const mineKey = document.getElementById('decks-mine-key');
      if (mineKey) mineKey.addEventListener('click', (e) => {
        if (!e.target.closest('.decks-mine-sort')) return;
        if (this.state.sortKey === 'my_rate') this._setSort('usage_share', 'desc');
        else this._setSort('my_rate', 'asc');
      });
      // Remember where the list was when a deck is opened from it.
      const list = document.querySelector('.p3-grid');
      if (list) list.addEventListener('click', (e) => {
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
      if (MetaScope.loads.savedAt()) return; // a copy is not a newer answer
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
      const when = d.getDate() + ' ' + d.toLocaleString('en-US', { month: 'short' }) + ' ' + d.getFullYear() + ', ' +
        d.toLocaleString('en-US', { hour: 'numeric', minute: '2-digit' });
      el.hidden = false;
      el.innerHTML = failed
        ? 'Could not check for newer numbers. Showing numbers saved ' + escapeHtml(when) + '. <button type="button" class="btn btn-ghost" data-retry>Try again</button>'
        : 'Numbers saved ' + escapeHtml(when) + '. Checking for newer ones.';
      el.classList.toggle('is-failed', !!failed);
      el.classList.toggle('ds-note', !!failed);
      el.classList.toggle('is-warn', !!failed);
      const b = el.querySelector('[data-retry]');
      if (b) b.addEventListener('click', () => { b.disabled = true; MetaScope.loads.retry(); });
    },
    _paintSaved() {
      const hit = this._readSaved(getDivision() + '|' + this.state.mode);
      if (!hit) return false;
      this._take(hit.rows);
      this.state.yours = null; // saved rows: no newer column beside them
      this._answered = true;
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
    // The rows the page ships with are the skeleton: one shape, written once.
    _skeletonHtml() { return this._skel || ''; },
    async load() {
      const gen = ++this._loadGen;
      const ui = MetaScope.ui, loads = MetaScope.loads;
      const division = getDivision();
      const mode = this.state.mode;
      const key = division + '|' + mode;
      const view = key + '|' + Array.from(MetaScope.state.tournamentIds) + '|' + MetaScope.state.last6w;
      const table = document.querySelector('#decks-table');
      const tbody = table;
      const wrap = table;
      const stateHost = document.getElementById('decks-state');
      const signal = batch('decks');
      batch('decks-yours');
      // What the rows on screen are, so that a lost request can go back to them.
      const scope = division + '|' + Array.from(MetaScope.state.tournamentIds) + '|' + MetaScope.state.last6w;
      const failed = loads.has('decks');
      loads.forget('decks');
      loads.forget('decks-mode'); // another press: the one that waited is over
      stateHost.innerHTML = '';
      table.hidden = false;
      const saved = this._view === view && this.state.stats.length ? null : this._paintSaved();
      if (saved) { this._view = view; this._shown = { view, scope, mode }; ui.stale([wrap, '#decks-unknown'], false); }
      else if (this._view !== view) {
        this._savedLine(null);
        if (this.state.stats.length && !failed) ui.stale([wrap, '#decks-unknown'], true);
        else {
          ui.stale([wrap, '#decks-unknown'], false);
          tbody.innerHTML = this._skeletonHtml();
          document.getElementById('decks-longtail').hidden = true;
          document.getElementById('decks-unknown').innerHTML = '';
        }
      } else ui.stale([wrap, '#decks-unknown'], false);
      const ask = async () => {
        if (this._view !== view) loads.start('decks');
        try {
          const stats = await api('/api/decks?division=' + division + '&merge=' + mode, { timeoutMs: 45000, signal });
          if (gen !== this._loadGen || division !== getDivision() || mode !== this.state.mode) return;
          loads.done('decks');
          stateHost.innerHTML = '';
          table.hidden = false;
          this._savedLine(null);
          this.state.yours = null;
          this._take(stats);
          this._view = view;
          this._shown = { view, scope, mode };
          this._answered = true;
          this.renderTable();
          ui.land([wrap, '#decks-unknown']);
          if (this._defaultScope()) this._writeSaved(key, stats);
          this._loadYours();
        } catch (e) {
          if (gen !== this._loadGen) return;
          const hit = this._readSaved(key);
          if (this._view === view) {
            if (hit) this._savedLine(hit.t, true);
            loads.fail('decks', e, { keep: true, retry: ask });
            return;
          }
          if (this._backToShown(scope, mode, e)) return;
          this.state.stats = []; this.state.unknown = []; this.state.yours = null;
          this._answered = false; this._shown = null;
          ui.stale([wrap, '#decks-unknown'], false);
          tbody.innerHTML = '';
          table.hidden = true;
          document.getElementById('decks-longtail').hidden = true;
          document.getElementById('decks-unknown').innerHTML = '';
          document.querySelectorAll('[data-decks-chips] .chip-n').forEach(n => { n.textContent = ''; });
          loads.fail('decks', e, { what: 'the deck list for ' + _scopeWord(), hosts: [stateHost], retry: ask });
        }
      };
      await ask();
    },

    // Only the mode changed and the request was lost: the pill, the address and
    // the rows go back to what is on screen, with one line that says so.
    _backToShown(scope, mode, err) {
      const was = this._shown;
      if (!was || was.scope !== scope || was.mode === mode || !this.state.stats.length) return false;
      this.state.mode = was.mode;
      this._view = was.view;
      this._saveView();
      if (this._modeStep) history.back(); // the press led nowhere: its step goes too
      document.querySelectorAll('.seg-toggle[data-decks-mode] .seg-btn').forEach(b =>
        b.classList.toggle('is-active', b.dataset.mode === was.mode));
      MetaScope.loads.done('decks'); // settled: nothing is on its way
      MetaScope.ui.stale([document.getElementById('decks-table'), '#decks-unknown'], false);
      const el = document.getElementById('decks-saved');
      // No connection: the line at the foot of the window says so, and the view
      // that was pressed opens by itself later. One message, never two.
      if ((err && err.isNetwork) || navigator.onLine === false) {
        motion.refuse(document.querySelector('.seg-toggle[data-decks-mode]')); this._paintMode();
        MetaScope.loads.opensLater('decks-mode', mode, err || { isNetwork: true }, () => MetaScope.views.step(() => {
          this.state.mode = mode;
          this._saveView();
          document.querySelectorAll('.seg-toggle[data-decks-mode] .seg-btn').forEach(b => b.classList.toggle('is-active', b.dataset.mode === mode));
          this.load();
        }));
      } else if (el) {
        el.textContent = 'Could not load ' + (mode === 'family' ? 'Families' : 'Versions') + '. Still showing ' +
          (was.mode === 'family' ? 'Families' : 'Versions') + '.';
        el.hidden = false;
      }
      if (!this.state.yours) this._loadYours();
      return true;
    },

    // ---- "your deck" column, only when a deck is pinned. Its own page holds a
    // rate against every opponent, the same numbers its matchup list shows.
    async _loadYours() {
      const mine = MetaScope.ui.myDeck.get(), scope = MetaScope.mine.scope();
      this.state.yoursFailed = false;
      this._mineChips();
      if (!mine) {
        this.state.yours = null;
        if (this.state.sortKey === 'my_rate') this._setSort('usage_share', 'desc');
        else this.renderTable();
        return;
      }
      if (this.state.yours && (this.state.yours.key !== mine.archetype || this.state.yours.scope !== scope)) { this.state.yours = null; this.renderTable(); }
      const gen = this._loadGen, signal = batch('decks-yours'), mode = this.state.mode;
      try {
        const d = await api('/api/decks/' + encodeURIComponent(mine.archetype) + '?roster=0&division=' + getDivision(), { timeoutMs: 45000, signal });
        if (gen !== this._loadGen) return;
        const sg = (mode === 'family' && d.signals_family) || d.signals || {};
        const map = {};
        (sg.all || []).forEach(c => {
          if (!c.mirror && c.win_rate != null && c.games >= MetaScope.ui.FEW_GAMES) map[c.opponent] = c;
        });
        this.state.yours = { key: mine.archetype, scope, map };
        this.renderTable();
      } catch (e) {
        // The column just does not show. A chip that needs it says so.
        if (gen !== this._loadGen || (e && e.name === 'AbortError')) return;
        this.state.yoursFailed = true;
        if (_MINE_CHIPS.indexOf(this.state.chip) >= 0) this.renderTable();
      }
    },
    _yoursMap() {
      const mine = MetaScope.ui.myDeck.get(), y = this.state.yours;
      return mine && y && y.key === mine.archetype && y.scope === MetaScope.mine.scope() ? y.map : {};
    },

    // ---- "Good for me" and "Bad for me": only with a pinned deck ----
    _initMine() {
      this._mineChips();
      MetaScope.mine.watch(() => {
        this._mineChips();
        if (!MetaScope.ui.myDeck.get() && _MINE_CHIPS.indexOf(this.state.chip) >= 0) {
          this.state.chip = 'all';
          this._setSort('usage_share', 'desc');
        }
        // The pin changed somewhere else: no event of this page will say so.
        this._loadYours();
      });
    },
    _metText(c) {
      const said = MetaScope.ui.faces(c.expected_faces).replace('~', '');
      return said + (said === '1.0' ? ' round' : ' rounds');
    },
    _mineChips() {
      const pin = MetaScope.ui.myDeck.get();
      document.querySelectorAll('.chip--mine').forEach(c => { c.hidden = !pin; });
    },
    // 53% or more, 100 games, and the likely range clear of 50. "Bad" mirrors it.
    _forMe(row, chip) {
      const ui = MetaScope.ui, c = this._yoursMap()[row.archetype];
      if (!c || c.games < ui.THIN_GAMES) return false;
      const iv = ui.interval(c.win_rate, c.games);
      return chip === 'good' ? c.win_rate >= ui.EVEN_HI && iv.lo > 50 : c.win_rate <= ui.EVEN_LO && iv.hi < 50;
    },
    _mineRule() {
      const mine = MetaScope.ui.myDeck.get(), chip = this.state.chip;
      if (!mine || _MINE_CHIPS.indexOf(chip) < 0) return '';
      if (this.state.yoursFailed) return 'Could not load ' + mine.name + '\u2019s matchups.';
      if (!Object.keys(this._yoursMap()).length) {
        return this.state.yours ? mine.name + ' has too few games here to call any matchup.' : 'Getting ' + mine.name + '\u2019s matchups.';
      }
      return mine.name + ' wins ' + (chip === 'good' ? MetaScope.ui.EVEN_HI + '% or more' : MetaScope.ui.EVEN_LO + '% or less') +
        ', most met first.' + (MetaScope.getDay() !== 'all' ? ' Matchups count all days.' : '');
    },

    _day2(v) {
      if (v == null) return '\u2014';
      return v > 0 && v < 1 ? 'under 1%' : Number(v).toFixed(0) + '%';
    },
    // The one number a row shows: the value the list is sorted by. Share of players when the sort has no number of its own.
    _lead(r, ctx) {
      const ui = MetaScope.ui, key = this.state.sortKey, yc = ctx.yours[r.archetype];
      const share = Number(r.usage_share || 0).toFixed(1) + '%';
      switch (key) {
        case 'win_rate': return ui.noGames(r) ? '\u2014' : ui.winRate(r);
        case 'field_rate': return r.field_rate != null ? Number(r.field_rate).toFixed(1) + '%' : '\u2014';
        case 'cut_index': return ui.noGames(r) || r.cut_index == null ? '\u2014' : Number(r.cut_index).toFixed(2) + 'x';
        case 'player_count': return ui.num(r.player_count);
        case 'day2_conversion': return this._day2(r.day2_conversion);
        case 'avg_placing': return r.avg_placing != null ? '#' + ui.num(Math.round(r.avg_placing)) : '\u2014';
        case 'consistency_score': return r.consistency_score != null ? r.consistency_score.toFixed(0) : '\u2014';
        case 'trend_delta': return r.trend_delta != null ? (r.trend_delta > 0 ? '+' : '') + Number(r.trend_delta).toFixed(1) : '\u2014';
        case 'my_rate': case 'my_met': return yc ? Number(yc.win_rate).toFixed(0) + '%' : '\u2014';
        default: return share;
      }
    },
    // What stands behind the row: its numbers, then its four acts as tiles two by two. On a wide screen the same stands beside the list.
    _moreHtml(r, ctx, rail) {
      const ui = MetaScope.ui, key = this.state.sortKey;
      const shown = ui.deckName(r) + ui.plainTag(r, ctx.all);
      const t = r.trend || {}, dir = t.direction || 'flat';
      const single = t.recent_events != null && t.recent_events < 2;
      const last = t.recent_share != null && !single && dir !== 'none' ? Number(t.recent_share).toFixed(1) + '%' : '';
      const arrow = dir === 'up' ? '\u25B2 ' : dir === 'down' ? '\u25BC ' : '';
      const versions = r.variant_count > 1 ? r.variant_count : 0;
      const few = !ui.rankable(r);
      const iv = key === 'win_rate' && !ui.noGames(r) ? ui.interval(r.win_rate, r.games) : null;
      const cut = ui.noGames(r) || r.cut_index == null ? '\u2014'
        : (r.cut_slots != null && r.cut_slots < 15 ? ui.num(r.cut_slots) + (Number(r.cut_slots) === 1 ? ' place' : ' places') : Number(r.cut_index).toFixed(2) + 'x');
      const isMine = !!ui.myDeck.row([r]);
      const yc = isMine ? null : ctx.yours[r.archetype];
      const fact = (dt, dd, cls) => '<div' + (cls ? ' class="' + cls + '"' : '') + '><dt>' + dt + '</dt><dd>' + dd + '</dd></div>';
      const winFact = fact('Win rate' + (few ? ', few games' : ''), ui.noGames(r) ? '\u2014' : ui.winRate(r) + (iv ? ' <span class="t-label">(' + iv.lo.toFixed(0) + ' to ' + iv.hi.toFixed(0) + ')</span>' : ''));
      // Four at rest; the rest stands in one fold.
      const facts = [
        fact('Share of players', Number(r.usage_share || 0).toFixed(1) + '%'), winFact,
        fact('Top 32 for its size', cut), fact('Made Day 2', this._day2(r.day2_conversion)),
        yc ? fact(escapeHtml(ctx.mine.name) + ' against it' + (yc.games < ui.THIN_GAMES ? ', ' + ui.num(yc.games) + ' games' : ''),
          '<span class="' + (yc.games < ui.THIN_GAMES ? '' : yc.win_rate >= ui.EVEN_HI ? 't-win' : yc.win_rate <= ui.EVEN_LO ? 't-lose' : '') + '">' + Number(yc.win_rate).toFixed(0) + '%</span>' +
          (key === 'my_met' ? ' <span class="t-label">' + this._metText(yc) + '</span>' : '')) : '',
      ].join('');
      const rest = [
        last ? fact('Share, last ' + (t.recent_events || 3) + ' events', '<span class="' + (dir === 'up' ? 't-win' : dir === 'down' ? 't-lose' : '') + '">' + arrow + '</span>' + last) : '',
        r.field_rate != null ? fact('Expected win rate', Number(r.field_rate).toFixed(1) + '%') : '',
        r.avg_placing != null ? fact('Average finish', '#' + ui.num(Math.round(r.avg_placing))) : '',
        r.consistency_score != null ? fact('Steady results', r.consistency_score.toFixed(0) + ' of 100') : '',
        fact('Players', ui.num(r.player_count)), fact('Games', ui.num(r.games)),
        versions ? fact('Versions', versions) : '',
      ].join('');
      const sorted = ['field_rate', 'avg_placing', 'consistency_score', 'trend_delta', 'player_count'].indexOf(key) >= 0;
      const more = '<details class="fold p3-rest"' + (sorted ? ' open' : '') + '><summary class="item" data-does="fold"><span class="item-content"><span class="item-title">More numbers</span></span>' +
        '<span class="item-actions"><i class="row-chev" aria-hidden="true"></i></span></summary><div class="fold-body"><dl class="row-facts">' + rest + '</dl></div></details>';
      const on = this.state.picks.indexOf(r.archetype) >= 0, full = !on && this.state.picks.length >= 2;
      const ic = MetaScope.icon, lab = w => '<span class="act-tile-label">' + w + '</span>';
      MetaScope.deck.best(r.archetype).catch(() => {});
      const href = '/decks/' + encodeURIComponent(r.archetype);
      const copy = '<button type="button" class="act-tile" data-does="copy" data-deck-copy>' + ic('copy', 24) + lab('Copy list') + '</button>';
      const best = '<a class="act-tile" data-does="go" href="' + escapeHtml(MetaScope.deck.url(r.archetype, { hash: 'best-lists' })) + '">' + ic('list', 24) + lab('Best 5 lists') + '</a>';
      const pick = '<button type="button" class="act-tile deck-pick" data-does="over" aria-haspopup="dialog" data-pick="' + escapeHtml(r.archetype) + '" aria-pressed="' + on + '"' + (full ? ' disabled' : '') + '>' + ic('rows', 24) + lab(this._pickWords(r.archetype)) + '</button>';
      // Beside the list (wide) the picked deck has its one primary, Open deck, then three tiles. In an opened row: four tiles, no primary (law, section 4).
      return '<dl class="row-facts">' + facts + '</dl>' + more + (rail
        ? '<div class="acts acts--1 p3-acts" data-deck="' + escapeHtml(r.archetype) + '"><a class="btn btn-primary btn-xl btn-block" data-does="go" data-vt="deck" href="' + href + '">Open deck</a>' +
          '<div class="act-tiles">' + copy + best + pick + '</div></div>'
        : '<div class="act-tiles p3-tiles" data-deck="' + escapeHtml(r.archetype) + '">' +
          '<a class="act-tile" data-does="go" data-vt="deck" href="' + href + '" aria-label="Open deck, ' + escapeHtml(shown) + '">' + ic('cards', 24) + lab('Open deck') + '</a>' + copy + best + pick + '</div>');
    },
    _rowHtml(r, ctx) {
      const ui = MetaScope.ui, key = this.state.sortKey;
      const shown = ui.deckName(r) + ui.plainTag(r, ctx.all);
      const name = escapeHtml(r.archetype);
      const t = r.trend || {}, dir = t.direction || 'flat';
      const single = t.recent_events != null && t.recent_events < 2;
      const hasLast = t.recent_share != null && !single && dir !== 'none';
      const along = v => Math.min(100, Math.max(2, v / ctx.maxShare * 100)).toFixed(1);
      const bar = '<span class="bar" aria-hidden="true"><i style="width:' + (ctx.maxShare ? along(r.usage_share) : 0) + '%"></i>' +
        (hasLast && ctx.maxShare && Math.abs(t.recent_share - r.usage_share) >= 1 ? '<u style="left:' + along(t.recent_share) + '%"></u>' : '') + '</span>';
      const art = r.card_hint
        ? '<img class="arch-thumb arch-thumb-ph face-img" width="245" height="342" alt="" loading="lazy"' + cardImageAttrs(r.card_hint, r.card_image_url) + '>' : '<span class="art-name">' + escapeHtml(shown) + '</span>';
      const isMine = !!ui.myDeck.row([r]);
      const few = !ui.rankable(r), pinned = isMine && ctx.byDefault;
      const picked = this.state.picks.indexOf(r.archetype) >= 0;
      const proven = r.off_meta && this.state.chip === 'under2';
      const lead = this._lead(r, ctx);
      // Wide: a second number, the win rate (the share when the list is sorted by the win rate).
      const second = key === 'win_rate' ? Number(r.usage_share || 0).toFixed(1) + '%' : (ui.noGames(r) ? '\u2014' : ui.winRate(r));
      const open = ctx.wide && this.state.open === r.archetype;
      const label = shown + (isMine ? ', my deck' : '') + ', ' + _DECK_SORTS[key][0].toLowerCase() + ' ' + lead + (few ? ', few players or games' : '');
      return '<li><details class="row-l deck-row' + (isMine ? ' is-mine' : '') + (pinned ? ' is-pinned' : '') + (few ? ' is-few' : '') + (picked ? ' is-picked' : '') + (open ? ' is-open' : '') +
          '" name="decks-row" data-archetype="' + name + '" data-object="deck:' + name + '" data-art-colour="' + name + '">' +
        '<summary class="item" data-does="' + (ctx.wide ? 'pick' : 'fold') + '" aria-label="' + escapeHtml(label) + '"' + (ctx.wide ? ' role="radio" aria-checked="' + open + '"' : '') + '>' +
          '<span class="item-media art">' + art + '</span>' +
          '<span class="item-content"><span class="item-title">' + escapeHtml(shown) + '</span>' + bar +
            (isMine ? '<span class="item-desc">My deck</span>' : proven ? '<span class="item-desc">More places than chance gives</span>' : '') + '</span>' +
          '<span class="item-actions"><span class="row-num">' + lead + '</span>' + (ctx.wide ? '<span class="row-num p3-num-b">' + second + '</span>' : '') +
            (ctx.wide ? '' : '<i class="row-chev" aria-hidden="true"></i>') + '</span></summary>' +
        (ctx.wide ? '' : '<div class="row-more">' + this._moreHtml(r, ctx) + '</div>') + '</details></li>';
    },
    _wireRows(host) {
      host.querySelectorAll('details.deck-row').forEach(d => {
        const sum = d.firstElementChild;
        sum.addEventListener('click', (e) => {
          if (this._isWide()) { e.preventDefault(); this._pickDeck(d.dataset.archetype); return; }
          // One open at a time (browsers without details[name] too).
          if (!d.open) host.querySelectorAll('details.deck-row[open]').forEach(o => { if (o !== d) o.open = false; });
        });
      });
    },
    // Wide: the picked deck stands beside the list, with its numbers and its acts.
    _pickDeck(name) {
      this.state.open = name;
      document.querySelectorAll('#decks-table details.deck-row').forEach(d => {
        const on = d.dataset.archetype === name;
        d.classList.toggle('is-open', on);
        d.firstElementChild.setAttribute('aria-checked', String(on));
      });
      this._paintRail();
    },
    _paintRail() {
      const rail = document.getElementById('decks-rail');
      if (!rail) return;
      const ctx = this._ctx, r = ctx && this.pickRow(this.state.open);
      if (!this._isWide() || !r) { rail.innerHTML = ''; return; }
      const ui = MetaScope.ui, shown = ui.deckName(r) + ui.plainTag(r, ctx.all);
      const art = r.card_hint
        ? '<img class="arch-thumb arch-thumb-ph face-img" width="245" height="342" alt="" loading="lazy"' + cardImageAttrs(r.card_hint, r.card_image_url) + '>' : '<span class="art-name">' + escapeHtml(shown) + '</span>';
      rail.innerHTML = '<article class="p3-picked" data-object="deck:' + escapeHtml(r.archetype) + '" data-art-colour="' + escapeHtml(r.archetype) + '">' +
        '<span class="art p3-picked-art lit is-lead">' + art + '</span>' +
        '<h2 class="t-heading">' + escapeHtml(shown) + '</h2>' + this._moreHtml(r, ctx, true) + '</article>';
      fadeInImages(rail);
      if (window.MetaArt && MetaArt.scan) MetaArt.scan(rail);
    },
    _applyChip(rows, chip) {
      switch (chip) {
        case 'rising': return rows.filter(r => (r.trend || {}).direction === 'up');
        case 'falling': return rows.filter(r => (r.trend || {}).direction === 'down');
        // Wider than the dashboard's Off meta watch: that card's proof (off_meta) is the mark "Proven" on the row.
        case 'under2': return rows.filter(r => r.usage_share < 2.0 && (r.cut_slots || 0) >= 3 && (r.cut_events || 0) >= 2);
        case 'good':
        case 'bad': return rows.filter(r => this._forMe(r, chip));
        default: return rows;
      }
    },
    // Missing values go last whichever way the column is sorted.
    _sorted(rows) {
      const key = this.state.sortKey, sign = this.state.sortDir === 'asc' ? 1 : -1;
      const yours = /^my_/.test(key) ? this._yoursMap() : null;
      // A field rate that covers under 60% of the field is shown but never leads.
      const val = r => key === 'archetype' ? MetaScope.ui.deckName(r)
        : key === 'field_rate' && r.field_coverage != null && r.field_coverage < 60 ? null
        : key === 'my_rate' ? (yours[r.archetype] || {}).win_rate
        : key === 'my_met' ? (yours[r.archetype] || {}).expected_faces
        : _RATE_SORTS.indexOf(key) >= 0 && MetaScope.ui.noGames(r) ? null
        : r[key];
      return rows.slice().sort((a, b) => {
        const va = val(a), vb = val(b);
        if (va == null || vb == null) return ((va == null) - (vb == null)) || (b.player_count - a.player_count);
        const d = key === 'archetype' ? va.localeCompare(vb) : va - vb;
        return d * sign || (b.player_count - a.player_count);
      });
    },
    // The rows that are ranked, and the ones with too little behind them that
    // follow under the divider.
    _ordered(rows) {
      const ui = MetaScope.ui, key = this.state.sortKey;
      let ok = null;
      if (_RATE_SORTS.indexOf(key) >= 0) ok = r => ui.rankable(r);
      if (key === 'my_rate') {
        const yours = this._yoursMap();
        // Until the column is in, the list keeps the order of the usage share.
        if (!Object.keys(yours).length) return { head: rows.slice().sort((a, b) => b.usage_share - a.usage_share), few: [] };
        ok = r => (yours[r.archetype] || {}).games >= ui.THIN_GAMES;
      }
      if (!ok) return { head: this._sorted(rows), few: [] };
      return { head: this._sorted(rows.filter(ok)), few: this._sorted(rows.filter(r => !ok(r))) };
    },
    _fewLine() {
      const ui = MetaScope.ui, mine = ui.myDeck.get();
      const text = this.state.sortKey === 'my_rate' && mine ? 'Under ' + ui.THIN_GAMES + ' games against ' + mine.name
        : 'Few games: under ' + ui.FEW_PLAYERS + ' players or ' + ui.THIN_GAMES + ' games';
      return '<li class="decks-few t-label">' + escapeHtml(text) + '</li>';
    },
    _leads() { return !!_LEAD_HEADS[this.state.sortKey]; },
    _ruleText(byDefault, total) {
      const rules = {
        rising: 'Share up 1 point or more in the last 3 events against the earlier ones, and more than chance explains.',
        falling: 'Share down 1 point or more in the last 3 events against the earlier ones, and more than chance explains.',
        under2: 'Under 2% of players, yet 3 or more top 32 spots across 2 or more events; few games prove little, ' +
          (this._applyChip(this.state.stats || [], 'under2').some(r => r.off_meta) ? 'so only decks marked Proven did better than chance.' : 'and none of these did better than chance so far.'),
      };
      const key = this.state.sortKey, rate = _RATE_SORTS.indexOf(key) >= 0;
      const last = rate ? ' Those with few games come last.' : '';
      if (this._mineRule()) return this._mineRule();
      if (rules[this.state.chip]) return rules[this.state.chip];
      if (this.state.search) return 'Searching all ' + total + ' decks.' + last;
      if (byDefault) return 'Top 80% of players. The rest are in the long tail.';
      if (rate) return total + ' decks.' + last;
      const mine = MetaScope.ui.myDeck.get();
      // Sorted by my deck, the line about my deck says it: one line, not two.
      if (key === 'my_rate' && mine) return Object.keys(this._yoursMap()).length ? '' : 'Getting ' + mine.name + '\u2019s matchups.';
      return 'All ' + total + ' decks ranked together.';
    },
    // Words in any order, without accents or apostrophes: "ns zoro" finds N's Zoroark.
    _searched(rows) {
      const ui = MetaScope.ui, q = this.state.search;
      const has = s => !!s && ui.matchesWords(s, q);
      return q ? rows.filter(r => has(r.archetype + ' ' + (r.display_name || '')) || (r.versions || []).some(has)) : rows;
    },
    _renderControls(all, byDefault) {
      const found = this._searched(all); // the choices count what a tap would show
      const counts = {
        all: found.length, rising: this._applyChip(found, 'rising').length,
        falling: this._applyChip(found, 'falling').length, under2: this._applyChip(found, 'under2').length,
      };
      // No number until the matchups are in: a zero would be a claim.
      if (Object.keys(this._yoursMap()).length) _MINE_CHIPS.forEach(c => { counts[c] = this._applyChip(found, c).length; });
      else _MINE_CHIPS.forEach(c => { counts[c] = ''; });
      document.querySelectorAll('[data-decks-chips] [data-chip]').forEach(c => {
        const on = c.dataset.chip === this.state.chip;
        c.classList.toggle('is-active', on);
        c.setAttribute(c.hasAttribute('aria-checked') ? 'aria-checked' : 'aria-pressed', String(on));
        const n = c.querySelector('.chip-n');
        if (n) n.textContent = all.length ? counts[c.dataset.chip] : '';
      });
      // The button says how much is on: the filter, and Versions.
      const on = (this.state.chip !== 'all' ? 1 : 0) + (this.state.mode === 'variant' ? 1 : 0);
      const word = document.getElementById('decks-filters-word');
      if (word) word.textContent = on ? 'Filters, ' + on + ' on' : 'Filters';
      const rule = document.getElementById('decks-rule');
      if (rule) {
        const text = all.length ? this._ruleText(byDefault, all.length) : '';
        // At rest the list explains nothing: what a filter means stands under the bar only while it is on.
        const say = this.state.chip !== 'all' || this._mineRule() ? text : '';
        rule.textContent = say; rule.hidden = !say;
      }
      const hasField = all.some(r => r.field_rate != null);
      const covs = all.map(r => r.field_coverage).filter(Boolean);
      const covText = covs.length ? ' Based on matchups covering about ' + Math.round(Math.max.apply(null, covs)) +
        '% of the field. Decks under 60% covered sort last.' : '';
      const fieldHelp = document.getElementById('decks-help-field');
      if (fieldHelp) {
        fieldHelp.hidden = !hasField;
        fieldHelp.querySelector('p').textContent = _FIELD_TIP + covText;
      }
      const mine = MetaScope.ui.myDeck.get();
      const sel = document.getElementById('decks-sort');
      if (sel) {
        const keys = Object.keys(_DECK_SORTS).filter(k => (k !== 'field_rate' || hasField) &&
          (k !== 'trend_delta' || this.state.sortKey === 'trend_delta') && (k !== 'my_rate' || mine) &&
          (k !== 'my_met' || this.state.sortKey === 'my_met'));
        const first = _DECK_SORTS[this.state.sortKey][1] === this.state.sortDir;
        const options = keys.map(k => '<option value="' + k + '">' + (k === this.state.sortKey ? 'Sort: ' + _DECK_SORTS[k][3] + (first ? '' : ', turned') : _DECK_SORTS[k][0]) + '</option>').join('') +
          '<option value="_turn">Turn the order</option>';
        if (sel.innerHTML !== options) sel.innerHTML = options;
        sel.value = this.state.sortKey;
      }
      // Wide: what the two numbers of a row are.
      const a = document.getElementById('decks-col-a'), b = document.getElementById('decks-col-b');
      if (a) a.textContent = _DECK_SORTS[this.state.sortKey][2] || 'Share of players';
      if (b) b.textContent = this.state.sortKey === 'win_rate' ? 'Share of players' : 'Win rate';
    },
    _renderUnknown() {
      const host = document.getElementById('decks-unknown');
      if (!host) return;
      const ui = MetaScope.ui;
      const rows = this.state.unknown || [];
      const main = rows.find(r => /^unknown$/i.test(r.archetype));
      const line = (href, title, desc) => '<a class="item row-m" data-does="go" href="' + href + '"><span class="item-content"><span class="item-title">' + title + '</span><span class="item-desc">' + desc + '</span></span><span class="item-actions"><i class="row-chev row-chev--go" aria-hidden="true"></i></span></a>';
      host.innerHTML = (main && main.player_count ? line('/decks/Unknown', ui.num(main.player_count) + ' players without a published list', 'Not ranked' + escapeHtml(ui.unlistedWhere(main.player_count))) : '') +
        rows.filter(r => r !== main && r.player_count).map(r => line('/decks/' + encodeURIComponent(r.archetype), ui.num(r.player_count) + ' players on lists that fit no deck', escapeHtml(r.archetype))).join('');
    },
    renderTable() {
      const out = motion.swap('#decks-table', () => this._renderTable(), 'details.deck-row', 'data-archetype');
      this._afterTable();
      return out;
    },
    // The field as pictures: a slice as wide as the deck's share. The eight most played, then the rest.
    _renderStrip(all) {
      const strip = document.getElementById('decks-strip'), line = document.getElementById('decks-strip-line');
      if (!strip) return;
      const ui = MetaScope.ui, top = all.slice().sort((x, y) => (y.usage_share || 0) - (x.usage_share || 0)).slice(0, 8);
      const sig = top.map(r => r.archetype + r.usage_share).join('|');
      document.getElementById('decks-field').hidden = !top.length;
      if (!top.length || strip.dataset.sig === sig) return;
      const first = !strip.dataset.sig;
      strip.dataset.sig = sig;
      const rest = Math.max(0, 100 - top.reduce((s, r) => s + (r.usage_share || 0), 0));
      strip.innerHTML = top.map((r, i) => '<li style="--share:' + Number(r.usage_share || 0).toFixed(1) + ';--i:' + i + '" data-art-colour="' + escapeHtml(r.archetype) +
        '" title="' + escapeHtml(ui.deckName(r) + ' ' + Number(r.usage_share || 0).toFixed(1) + '%') + '">' +
        (r.card_hint ? '<img class="arch-thumb arch-thumb-ph face-img" width="245" height="342" alt=""' + cardImageAttrs(r.card_hint, r.card_image_url) + '>' : '') + '</li>').join('') +
        (rest >= 0.5 ? '<li class="is-other" style="--share:' + rest.toFixed(1) + '" title="other ' + rest.toFixed(1) + '%"></li>' : '');
      if (first) strip.classList.add('is-arriving');
      fadeInImages(strip);
      if (window.MetaArt && MetaArt.scan) MetaArt.scan(strip);
      const lead = top[0], vars = { deck: ui.deckName(lead), pct: Number(lead.usage_share || 0).toFixed(1) };
      const fallback = vars.deck + ' is played by ' + vars.pct + '% of players';
      line.textContent = fallback;
      if (window.MetaCopy) MetaCopy.ready.then(c => { line.textContent = c.say('decks.strip', vars, fallback); });
    },
    _renderTable() {
      const all = this.state.stats || [];
      const q = this.state.search;
      const table = document.getElementById('decks-table');
      const stateHost = document.getElementById('decks-state');
      const tailHost = document.getElementById('decks-longtail');
      const cols = document.getElementById('decks-cols');
      if (!all.length && !(this.state.unknown || []).length && !this._answered) return;
      table.removeAttribute('aria-busy');
      this._renderUnknown();
      this._renderStrip(all);
      // An answer with no deck in it, or results whose lists are not published
      // yet: say which instead of an empty list.
      if (!all.length) {
        const ids = MetaScope.state.tournamentIds;
        table.hidden = true; tailHost.hidden = true; if (cols) cols.hidden = true;
        stateHost.innerHTML = (this.state.unknown || []).length ? MetaScope.ui.unpublishedState()
          : '<div class="empty" role="status"><div class="empty-content"><p class="empty-title">No decks in this view</p><p class="empty-desc">Pick more events or another division.</p></div>' +
            (ids.size || MetaScope.state.last6w ? '<div class="empty-foot"><button type="button" class="btn btn-primary btn-lg" data-does="commit" data-scope-reset>Current Meta</button></div>' : '') + '</div>';
        table.innerHTML = '';
        this._renderControls(all, true);
        this._ctx = null; this._paintRail();
        return;
      }
      table.hidden = false; if (cols) cols.hidden = false;
      stateHost.innerHTML = '';
      const byDefault = !q && this.state.chip === 'all' && this.state.sortDir === 'desc' &&
        (this.state.sortKey === 'usage_share' || this.state.sortKey === 'player_count');
      const filtered = this._searched(this._applyChip(all, this.state.chip));
      const mine = MetaScope.ui.myDeck.get();
      let { head, few } = this._ordered(filtered);
      if (byDefault) {
        // The pinned deck stands first, wherever its share puts it.
        const own = MetaScope.ui.myDeck.row(filtered);
        if (own) head = [own].concat(head.filter(r => r !== own));
      }
      this._renderControls(all, byDefault);
      const wide = this._isWide();
      const ctx = this._ctx = { mine, all, byDefault, wide, yours: this._yoursMap(), maxShare: Math.max.apply(null, all.map(r => r.usage_share || 0)) };
      const key = document.getElementById('decks-mine-key');
      if (key) {
        const any = mine && Object.keys(ctx.yours).length;
        key.hidden = !any || _MINE_CHIPS.indexOf(this.state.chip) >= 0 || this.state.sortKey !== 'my_rate';
        key.innerHTML = any ? escapeHtml(mine.name) + '\u2019s win rate against each deck, worst first.' : '';
      }
      // Ten rows, then 25 more at a press, or all. A search shows all it finds.
      const order = head.concat(few), fewAt = head.length;
      const cap = q ? order.length : Math.min(order.length, _HEAD_ROWS + (this.state.tail === Infinity ? order.length : this.state.tail));
      const left = order.length - cap;
      // A choice of my deck keeps the grey rows until its matchups are in.
      if (_MINE_CHIPS.indexOf(this.state.chip) >= 0 && !Object.keys(this._yoursMap()).length && !this.state.yours && !this.state.yoursFailed) {
        table.innerHTML = this._skel;
      } else if (!order.length) {
        table.innerHTML = '<li class="p3-none"><div class="empty" role="status"><div class="empty-content"><p class="empty-title">' +
          (q ? 'No deck matches ' + escapeHtml(q) : 'No deck fits this filter') + '</p></div>' +
          '<div class="empty-foot"><button type="button" class="btn btn-primary btn-lg decks-clear" data-does="commit">' + (q ? 'Clear search' : 'Show all decks') + '</button></div></div></li>';
        table.querySelector('.decks-clear').addEventListener('click', () => MetaScope.views.step(() => {
          this.state.search = ''; this.state.chip = 'all';
          document.getElementById('decks-search').value = '';
          this._setSort('usage_share', 'desc');
        }));
      } else {
        const shownRows = order.slice(0, cap);
        if (wide && !shownRows.some(r => r.archetype === this.state.open)) this.state.open = shownRows[0].archetype;
        table.innerHTML = shownRows.map((r, i) => (i === fewAt && few.length ? this._fewLine() : '') + this._rowHtml(r, ctx)).join('');
        if (!this._arrived) { this._arrived = true; table.classList.add('is-arriving'); }
        const firstRow = table.querySelector('summary'); if (firstRow) firstRow.dataset.f = 'A2-13';
        const moved = shownRows.find(r => r.trend && r.trend.recent_events >= 2);
        MetaScope.ui.tickSays(table, 'share in the last ' + (moved ? moved.trend.recent_events : 3) + ' events');
        fadeInImages(table);
        if (window.MetaArt && MetaArt.scan) MetaArt.scan(table);
        this._wireRows(table);
      }
      const more = this.state.tail > 0 && cap > _HEAD_ROWS;
      tailHost.hidden = q ? true : !(left > 0 || more);
      const btn = document.getElementById('decks-longtail-btn'), every = document.getElementById('decks-longtail-all'), hide = document.getElementById('decks-longtail-hide');
      btn.textContent = 'Show ' + Math.min(_TAIL_STEP, left) + ' more';
      every.textContent = 'Show all ' + order.length;
      btn.hidden = left <= 0;
      every.hidden = left <= _TAIL_STEP;
      hide.hidden = !more;
      this._paintRail();
    }
  };

  // ---------- Decks: two side by side, a quick look, find ----------
  // One deck page answer without its roster. The same question within 5 minutes
  // is answered from memory, so the sheet and the hover card share it.
  const _quickDeck = (name, signal) => api('/api/decks/' + encodeURIComponent(name) + '?division=' + getDivision() + '&roster=0',
    { timeoutMs: 45000, signal });
  // The matchups a page may name, as the server picked and ordered them (share
  // times points from 50, clear ones only). Never a second rule.
  function _namedCalls(d, grain) {
    const sg = (grain === 'family' && d.signals_family) || d.signals || {};
    const clear = list => (list || []).filter(r => r.clear);
    return { best: clear(sg.favorable), worst: clear(sg.unfavorable), all: sg.all || [] };
  }
  const _PICKS_KEY = 'mdDecksPicks';
  const _PLOTLY = 'https://cdn.plot.ly/plotly-2.35.2.min.js';

  Object.assign(MetaScope.decksList, {
    _initQuick() {
      try {
        const was = JSON.parse(sessionStorage.getItem(_PICKS_KEY));
        if (was && was.mode === this.state.mode && Array.isArray(was.names)) this.state.picks = was.names.slice(0, 2);
      } catch (e) { /* ignore */ }
      this._picksMode = this.state.mode;
      // The Compare tile: the first marks deck one, the second opens Side by side.
      document.addEventListener('click', e => {
        const tile = e.target.closest && e.target.closest('.deck-pick[data-pick]');
        if (!tile) return;
        const name = tile.dataset.pick, on = this.state.picks.indexOf(name) >= 0;
        this._togglePick(name, !on);
        if (!on && this.state.picks.length === 2) MetaScope.twoDecks.open(this.state.picks[0], this.state.picks[1], tile);
      });
      const go = document.getElementById('pick-go');
      if (go) go.addEventListener('click', () => MetaScope.twoDecks.open(this.state.picks[0], this.state.picks[1], go));
      const clear = document.getElementById('pick-clear');
      if (clear) clear.addEventListener('click', () => this._clearPicks());
      window.addEventListener('resize', () => this._fitBar());
      this._initMap();
    },

    // ---- two decks
    _pickWords(name) {
      const picks = this.state.picks;
      return picks.indexOf(name) >= 0 ? 'Picked' : 'Compare';
    },
    _togglePick(name, on) {
      const picks = this.state.picks.filter(n => n !== name);
      if (on && picks.length < 2) picks.push(name);
      this.state.picks = picks;
      this._paintPicks();
    },
    _clearPicks() {
      const first = this.state.picks[0];
      this.state.picks = [];
      this._paintPicks();
      // The bar is gone: the focus goes back to where the first pick was made.
      const at = Array.from(document.querySelectorAll('.deck-pick[data-pick]')).find(b => b.dataset.pick === first && b.offsetParent);
      if (at) at.focus({ preventScroll: true });
    },
    pickRow(name) { return (this.state.stats || []).find(r => r.archetype === name); },
    pickName(r) { return MetaScope.ui.deckName(r) + MetaScope.ui.plainTag(r, this.state.stats); },
    _paintPicks() {
      const s = this.state;
      document.querySelectorAll('.deck-pick[data-pick]').forEach(tile => {
        const on = s.picks.indexOf(tile.dataset.pick) >= 0;
        tile.setAttribute('aria-pressed', String(on));
        tile.disabled = !on && s.picks.length >= 2;
        const words = tile.querySelector('.act-tile-label');
        if (words) words.textContent = this._pickWords(tile.dataset.pick);
      });
      document.querySelectorAll('#decks-table details.deck-row').forEach(d => d.classList.toggle('is-picked', s.picks.indexOf(d.dataset.archetype) >= 0));
      try { sessionStorage.setItem(_PICKS_KEY, JSON.stringify({ mode: s.mode, names: s.picks })); } catch (e) { /* ignore */ }
      const bar = document.getElementById('pick-bar');
      if (!bar) return;
      // From the first pick on: the bar says what the picks are for.
      const any = s.picks.length > 0 && s.picks.every(n => this.pickRow(n));
      if (any) {
        const names = s.picks.map(n => this.pickName(this.pickRow(n)));
        const at = document.getElementById('pick-names'), say = names[1] ? names[0] + ' and ' + names[1] : names[0] + '. Pick one more to compare';
        if (at.textContent !== say) { at.textContent = say; if (!bar.hidden) motion.land(at); }
        document.getElementById('pick-go').disabled = !names[1];
      }
      document.body.classList.toggle('has-picks', any);
      motion.fold(bar, any);
      if (any) this._fitBar();
    },
    // Long names get their own line; what floats above the bar clears its real height.
    _fitBar() {
      const bar = document.getElementById('pick-bar'), words = document.getElementById('pick-names');
      if (!bar || bar.hidden || !words) return;
      const inner = bar.firstElementChild;
      inner.classList.remove('is-long');
      inner.classList.toggle('is-long', words.offsetHeight > 40);
      document.body.style.setProperty('--pick-h', (inner.offsetHeight + 8) + 'px');
    },
    _afterTable() {
      const s = this.state;
      // A family and a plain version share a name and not their numbers.
      if (this._picksMode !== s.mode) { this._picksMode = s.mode; s.picks = []; }
      // A deck that is not in this scope cannot be compared in it.
      if (this._answered && s.stats.length) s.picks = s.picks.filter(n => this.pickRow(n));
      this._paintPicks();
      this._drawMap();
    },

    // ---- the map: the dashboard's chart, closed until asked for
    _initMap() {
      const box = document.getElementById('decks-map');
      if (!box) return;
      // The drawing takes the browser's whole attention, so it waits until the fold has grown.
      box.addEventListener('toggle', () => {
        const host = document.getElementById('decks-map-chart');
        if (box.open && !host.firstElementChild) host.innerHTML = MetaScope.ui.skeleton(1, 420);
        clearTimeout(this._mapSoon);
        this._mapSoon = setTimeout(() => this._drawMap(), motion.still() ? 0 : 280);
      });
      document.addEventListener('md:mydeck', () => this._drawMap());
    },
    _plotly() {
      if (window.Plotly) return Promise.resolve();
      this._plotlyAsk = this._plotlyAsk || new Promise((ok, no) => {
        const tag = document.createElement('script');
        tag.src = _PLOTLY; tag.charset = 'utf-8';
        tag.onload = () => ok();
        tag.onerror = () => { tag.remove(); this._plotlyAsk = null; no(new Error('chart library')); };
        document.head.appendChild(tag);
      });
      return this._plotlyAsk;
    },
    async _drawMap() {
      const box = document.getElementById('decks-map'), host = document.getElementById('decks-map-chart');
      if (!box) return;
      box.hidden = !(this.state.stats || []).length;
      if (!box.open || !host || box.hidden) return;
      const mine = MetaScope.ui.myDeck.nameIn(this.state.stats);
      if (this._mapStats === this.state.stats && this._mapMine === mine && host.classList.contains('map')) return;
      if (!window.MetaScopeCharts) return;
      host.querySelectorAll(':scope > .skel-row, :scope > .skeleton, :scope > .skel-list').forEach(x => x.remove());
      this._mapStats = this.state.stats; this._mapMine = mine;
      // A dot is small under a thumb: it answers at the dot and under the map, with the way to
      // the deck, to a list and to its row. A picture on the map opens the deck.
      MetaScopeCharts.scatter('decks-map-chart', this.state.stats, {
        pinned: mine, picks: mine ? [{ archetype: mine, word: 'My deck' }] : [],
        onPick: name => this._mapPick(name),
      });
    },
    _mapPick(name) {
      const box = document.getElementById('decks-map-pick'), r = this.pickRow(name);
      if (!box || !r) return;
      motion.show(box, () => {
        box.hidden = false;
        box.innerHTML = '<p class="t-strong">' + escapeHtml(this.pickName(r)) + '</p><p class="t-label">' +
          Number(r.usage_share || 0).toFixed(1) + '% of players, ' + MetaScopeCharts.mapRate(r).toFixed(1) + '% ' + (MetaScopeCharts.mapFielded(r) ? 'wins against this field' : 'of its games won') + '</p>' +
          '<div class="acts acts--2" data-object="deck:' + escapeHtml(name) + '"><a class="btn btn-secondary btn-lg" data-does="go" href="' + escapeHtml(MetaScope.deck.url(name)) + '">Open deck</a>' +
          '<button type="button" class="btn btn-secondary btn-lg" data-does="go" data-map-row>Show in the list</button></div>';
      }, true);
      box.querySelector('[data-map-row]').addEventListener('click', () => this._showRow(name));
    },
    _showRow(name) {
      const s = this.state;
      const find = () => Array.from(document.querySelectorAll('#decks-table details.deck-row')).find(d => d.dataset.archetype === name && d.offsetParent);
      let row = find();
      if (!row && (s.search || s.chip !== 'all')) {
        s.search = ''; s.chip = 'all';
        const input = document.getElementById('decks-search');
        if (input) input.value = '';
        this._setSort('usage_share', 'desc');
        row = find();
      }
      while (!row && s.tail < s.stats.length) { s.tail += _TAIL_STEP; this._saveView(); this.renderTable(); row = find(); }
      if (!row) return;
      if (this._isWide()) this._pickDeck(name); else row.open = true;
      const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      row.scrollIntoView({ block: 'center', behavior: still ? 'auto' : 'smooth' });
      motion.tint(row);
    },
  });

  // ---- Two decks side by side
  MetaScope.twoDecks = {
    _ensure() {
      let el = document.getElementById('two-sheet');
      if (el) return el;
      el = document.createElement('div');
      el.id = 'two-sheet'; el.className = 'sheet pair-sheet two-sheet'; el.hidden = true;
      el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-labelledby', 'two-title');
      el.innerHTML = '<div class="sheet-head"><h3 class="sheet-title" id="two-title" tabindex="-1"></h3>' +
        '<button type="button" class="sheet-close" aria-label="Close">×</button></div>' +
        '<div class="sheet-body"><section class="two-match" id="two-match" aria-live="polite"></section><div id="two-table"></div></div>';
      document.body.appendChild(el);
      return el;
    },
    open(a, b, opener) {
      const list = MetaScope.decksList, ra = list.pickRow(a), rb = list.pickRow(b);
      if (!ra || !rb) return;
      const el = this._ensure();
      const grain = list.state.mode === 'variant' ? 'variant' : 'family';
      // In Versions the plain list shares its family's name, and that name's deck
      // page counts the whole family: its numbers may not stand for the one list.
      const side = r => ({ row: r, key: r.archetype, name: list.pickName(r),
        whole: grain === 'variant' && !!MetaScope.ui.plainTag(r, list.state.stats) });
      this._o = { a: side(ra), b: side(rb), grain };
      this._gen = (this._gen || 0) + 1;
      const o = this._o;
      MetaScope.pairSheet._title(el.querySelector('#two-title'), { deck: a, opponent: b, hint: ra.card_hint, image: ra.card_image_url,
        opponentHint: rb.card_hint, opponentImage: rb.card_image_url }, o.a.name, o.b.name);
      this._paint(null);
      MetaScope.sheet.open('two-sheet', opener);
      this._load();
    },
    async _load() {
      const o = this._o, gen = this._gen, ui = MetaScope.ui;
      const match = document.getElementById('two-match');
      match.innerHTML = '<h4 class="two-h">Their matchup</h4>' + ui.skeleton(1, 92);
      try {
        const [da, db] = await Promise.all([_quickDeck(o.a.key), _quickDeck(o.b.key)]);
        const rate = await this._meeting(da, db);
        if (gen !== this._gen) return;
        this._matchup(rate);
        this._paint({ a: da, b: db });
      } catch (e) {
        if (gen !== this._gen) return;
        match.innerHTML = '<h4 class="two-h">Their matchup</h4><div id="two-failed"></div>';
        this._paint(false);
        ui.errorState(document.getElementById('two-failed'), 'their matchup', () => this._load());
      }
    },
    // A against B: {win_rate, games, wins, losses, ties}, or null when they never met.
    async _meeting(da, db) {
      const o = this._o, find = (d, name) => _namedCalls(d, o.grain).all.find(r => r.opponent === name) || null;
      if (!o.a.whole) return find(da, o.b.key);
      if (!o.b.whole) {
        const r = find(db, o.a.key);
        return r && { win_rate: Math.round((100 - r.win_rate) * 10) / 10, games: r.games, wins: r.losses, losses: r.wins, ties: r.ties };
      }
      const d = await api('/api/matches?' + new URLSearchParams({ by_version: '1', division: getDivision(),
        archetype: o.a.key, opponent: o.b.key, opponent_exact: '1' }), { timeoutMs: 30000 });
      return (d.versions || []).find(v => v.version === o.a.key) || null;
    },
    _matchup(r) {
      const o = this._o, ui = MetaScope.ui, host = document.getElementById('two-match');
      let html = '<h4 class="two-h">Their matchup</h4>';
      if (!r || !r.games) {
        host.innerHTML = html + '<p class="pair-line">They have not met in this scope.</p>';
        return;
      }
      // A handful of games is not a rate: say how many, and leave the number out.
      if (r.games < ui.FEW_GAMES) {
        host.innerHTML = html + '<p class="pair-line">' + ui.num(r.games) + (r.games === 1 ? ' game' : ' games') +
          ' between them, too few to give a rate.</p><button type="button" class="btn btn-ghost two-matches">Matches between them</button>';
        this._wireMeeting(host, r);
        return;
      }
      const k = ui.bucket(r.win_rate), iv = ui.interval(r.win_rate, r.games);
      const word = k === 'favorable' ? 'wins' : k === 'unfavorable' ? 'loses' : 'is even in';
      html += '<div class="pair-rate pair-rate--' + k + '"><strong>' + Number(r.win_rate).toFixed(1) + '%</strong><span>' +
        escapeHtml(o.a.name) + ' ' + word + ' this matchup</span></div>' +
        '<div class="pair-bar">' + MetaScope.signalRow({ name: '', cls: k, rateText: '', barPct: MetaScope.barPct(r.win_rate), rate: r.win_rate, games: r.games, meta: '' }) + '</div>' +
        '<p class="pair-line pair-line--quiet">Likely between ' + iv.lo.toFixed(0) + '% and ' + iv.hi.toFixed(0) + '% \u00b7 ' +
        ui.num(r.games) + ' games' + (r.games < ui.THIN_GAMES ? '. Few games, so treat it as a hint.' : '') + '</p>' +
        '<button type="button" class="btn btn-ghost two-matches">Matches between them</button>';
      host.innerHTML = html;
      this._wireMeeting(host, r);
    },
    _wireMeeting(host, r) {
      const o = this._o, btn = host.querySelector('.two-matches');
      btn.addEventListener('click', () => MetaScope.pairSheet.open({
        deck: o.a.key, opponent: o.b.key, deckName: o.a.name, opponentName: o.b.name,
        rate: r.win_rate, games: r.games, wins: r.wins, losses: r.losses, ties: r.ties,
        merge: o.grain, hint: o.a.row.card_hint, image: o.a.row.card_image_url,
        opponentHint: o.b.row.card_hint, opponentImage: o.b.row.card_image_url,
      }, btn));
    },
    // The likely range of "Vs this field": the matchups it is weighted from, each
    // with its own spread. A mirror is 50 by definition.
    _fieldRange(side, d) {
      const rate = side.row.field_rate;
      if (rate == null || !d || side.whole) return null;
      let weight = 0, spread = 0;
      _namedCalls(d, this._o.grain).all.forEach(r => {
        const mirror = r.mirror || r.opponent === side.key, w = Number(r.opp_share) || 0;
        if (!w || (!mirror && !(r.eligible && r.games))) return;
        weight += w;
        if (!mirror) spread += w * w * (r.win_rate / 100) * (1 - r.win_rate / 100) / r.games;
      });
      if (!weight || !spread) return null;
      const h = 196 * Math.sqrt(spread) / weight;
      return { lo: rate - h, hi: rate + h };
    },
    // decks: {a, b} deck answers; null while they load; false when they did not.
    _paint(decks) {
      const o = this._o, ui = MetaScope.ui;
      const pct = v => (v == null ? '\u2014' : Number(v).toFixed(1) + '%');
      const span = iv => (iv ? Math.round(iv.lo) + ' to ' + Math.round(iv.hi) : '');
      const wait = '<span class="two-wait" aria-label="Loading"></span>';
      const cell = (side, key, d) => {
        const r = side.row;
        if (key === 'share') return { text: pct(r.usage_share) };
        if (key === 'win') { if (ui.noGames(r)) return { text: '\u2014' }; const iv = ui.interval(r.win_rate, r.games); return { text: pct(r.win_rate), iv, sub: span(iv) }; }
        if (key === 'field') {
          const iv = this._fieldRange(side, d);
          return { text: pct(r.field_rate), iv, sub: decks === null && r.field_rate != null && !side.whole ? wait : span(iv) };
        }
        if (key === 'cut') {
          const n = r.cut_slots, v = r.cut_index;
          const iv = v != null && n >= 15 ? { lo: v * (1 - 1.96 / Math.sqrt(n)), hi: v * (1 + 1.96 / Math.sqrt(n)) } : null;
          return { text: v == null ? '\u2014' : Number(v).toFixed(2) + 'x', iv, sub: n == null ? '' : n + (n === 1 ? ' cut' : ' cuts') };
        }
        if (key === 'day2') {
          const iv = r.day2_conversion == null ? null : ui.interval(r.day2_conversion, r.player_count);
          return { text: MetaScope.decksList._day2(r.day2_conversion), iv, sub: span(iv) };
        }
        const p = d && d.projection;
        if (side.whole) return { text: '\u2014' };
        if (decks === null) return { text: wait };
        if (!p || p.likely_low == null) return { text: '\u2014' };
        return { text: p.expected_wins.toFixed(1), iv: { lo: p.likely_low, hi: p.likely_high },
          sub: p.likely_low === p.likely_high ? String(p.likely_low) : p.likely_low + ' to ' + p.likely_high };
      };
      const rounds = (decks && ((decks.a.projection || decks.b.projection || {}).rounds)) || 9;
      const rows = [['share', 'Share of players'], ['win', 'Win rate'], ['field', 'Vs this field'],
        ['cut', 'Cut index'], ['day2', 'Day 2'], ['wins', 'Wins in ' + rounds + ' rounds']];
      let html = '<table class="two-rows"><thead><tr><th scope="col"><span class="two-sr">Measure</span></th>' +
        [o.a, o.b].map(s => '<th scope="col"><a href="/decks/' + encodeURIComponent(s.key) + '">' + escapeHtml(s.name) + '</a></th>').join('') +
        '</tr></thead><tbody>';
      rows.forEach(([key, label]) => {
        const x = cell(o.a, key, decks && decks.a), y = cell(o.b, key, decks && decks.b);
        // Bold only for a better number whose likely range stands clear of the other.
        const win = (m, n) => !!(m.iv && n.iv && m.iv.lo > n.iv.hi);
        const td = (c, best) => '<td' + (best ? ' class="is-better"' : '') + '><span class="two-v">' + c.text + '</span>' +
          (best ? '<span class="two-sr"> better</span>' : '') + (c.sub ? '<small>' + c.sub + '</small>' : '') + '</td>';
        html += '<tr data-row="' + key + '"><th scope="row">' + label + '</th>' + td(x, win(x, y)) + td(y, win(y, x)) + '</tr>';
      });
      html += '</tbody></table><p class="two-key">The small line under a number is its likely range. A number is bold when it is better and the two ranges do not overlap.</p>';
      const whole = [o.a, o.b].filter(s => s.whole);
      if (whole.length) html += '<p class="two-key">Deck pages count every ' + whole.map(s => escapeHtml(MetaScope.ui.deckName(s.row))).join(' and ') +
        ' version together, so wins in ' + rounds + ' rounds is left out for the plain list.</p>';
      if (decks === null) html += '<h4 class="two-h">Both are weak against</h4>' + ui.skeleton(2, 40);
      else if (decks) html += this._weak(decks, whole.length > 0);
      const host = document.getElementById('two-table');
      host.innerHTML = html;
      host.querySelectorAll('.two-go').forEach(btn => btn.addEventListener('click', () => {
        const side = o[btn.dataset.side], opp = MetaScope.decksList.pickRow(btn.dataset.opp) || {};
        const r = _namedCalls(decks[btn.dataset.side], o.grain).all.find(x => x.opponent === btn.dataset.opp);
        if (r) MetaScope.pairSheet.open({ deck: side.key, opponent: r.opponent, deckName: side.name, opponentName: r.display_name || r.opponent,
          rate: r.win_rate, games: r.games, wins: r.wins, losses: r.losses, ties: r.ties, merge: o.grain,
          hint: side.row.card_hint, image: side.row.card_image_url, opponentHint: opp.card_hint, opponentImage: opp.card_image_url }, btn);
      }));
    },
    // Matchups that are clear losses for both decks, the most costly for the two
    // together first: the server's cost (share times points from 50), added.
    _weak(decks, whole) {
      const o = this._o;
      const head = '<h4 class="two-h">Both are weak against</h4>';
      if (whole) return head + '<p class="pair-line pair-line--quiet">Shown in Families, where each deck has its own matchups.</p>';
      const b = new Map(_namedCalls(decks.b, o.grain).worst.map(r => [r.opponent, r]));
      const cost = r => (Number(r.opp_share) || 0) * (r.win_rate - 50);
      const both = _namedCalls(decks.a, o.grain).worst.filter(r => b.has(r.opponent))
        .map(r => [r, b.get(r.opponent)]).sort((x, y) => (cost(x[0]) + cost(x[1])) - (cost(y[0]) + cost(y[1])));
      if (!both.length) return head + '<p class="pair-line pair-line--quiet">No deck clearly beats both.</p>';
      const name = r => r.display_name || r.opponent + MetaScope.ui.plainTag(MetaScope.decksList.pickRow(r.opponent), MetaScope.decksList.state.stats);
      const rate = (r, who, side) => '<td><button type="button" class="two-v two-lose two-go" data-side="' + side + '" data-opp="' + escapeHtml(r.opponent) + '" title="' + escapeHtml(who + ' wins ' + r.win_rate.toFixed(1) + '% of ' + MetaScope.ui.num(r.games) + ' games') +
        '" aria-label="' + escapeHtml(who + ' against ' + name(r) + ', ' + r.win_rate.toFixed(0) + '%. Open the matchup') + '">' + r.win_rate.toFixed(0) + '%</button></td>';
      return head + '<table class="two-rows two-weak"><thead class="two-sr"><tr><th scope="col">Opponent</th><th scope="col">' + escapeHtml(o.a.name) +
        ' wins</th><th scope="col">' + escapeHtml(o.b.name) + ' wins</th></tr></thead><tbody>' +
        both.map(([x, y]) => '<tr><th scope="row"><a href="/decks/' + encodeURIComponent(x.opponent) + '">' + escapeHtml(name(x)) + '</a></th>' +
          rate(x, o.a.name, 'a') + rate(y, o.b.name, 'b') + '</tr>').join('') + '</tbody></table>';
    },
  };
  MetaScope.ui.layer.reopens('twoDecks', 'open', 'two-sheet', () => MetaScope.decksList._answered);

  // ---- The quick look at a deck: a mouse held on its name, or the keyboard on it.
  // Never on touch, where the name is simply a link.
  MetaScope.hoverCard = {
    WAIT: 300, GRACE: 160,
    init(root) {
      const host = document.querySelector(root);
      if (!host || this._host) return;
      this._host = host;
      const fine = () => window.matchMedia('(hover: hover) and (pointer: fine)').matches;
      const name = e => e.target.closest && e.target.closest('a.archetype-link');
      // The table holds the rows and, after it, the long tail: listen on the card.
      const area = host.closest('.decks-list-wrap') || host;
      area.addEventListener('pointerover', e => {
        const a = name(e);
        if (a && e.pointerType !== 'touch' && fine()) this._soon(a);
      });
      area.addEventListener('pointerout', e => {
        const a = name(e);
        if (a && !a.contains(e.relatedTarget)) this._leave();
      });
      area.addEventListener('focusin', e => {
        const a = name(e);
        if (a && fine() && a.matches(':focus-visible')) this._soon(a);
      });
      area.addEventListener('focusout', e => { if (name(e) && !(this._el && this._el.contains(e.relatedTarget))) this._leave(); });
      area.addEventListener('keydown', e => {
        // Tab from the name goes into its open card first.
        if (e.key !== 'Tab' || e.shiftKey || !name(e) || !this._el || this._el.hidden || this._at !== name(e)) return;
        e.preventDefault();
        this._el.querySelector('.dh-open').focus();
      });
      document.addEventListener('keydown', e => {
        if (e.key !== 'Escape' || !this._el || this._el.hidden) return;
        const back = this._el.contains(document.activeElement) && this._at;
        this.hide();
        if (back) { this._quiet = true; back.focus({ preventScroll: true }); this._quiet = false; }
      });
      window.addEventListener('scroll', () => this.hide(), { passive: true });
      window.addEventListener('resize', () => this.hide(), { passive: true });
      document.addEventListener('md:scope', () => this.hide());
      document.addEventListener('pointerdown', e => { if (this._el && !this._el.contains(e.target)) this.hide(); });
    },
    _soon(a) {
      if (this._quiet) return;
      clearTimeout(this._out);
      if (this._at === a && this._el && !this._el.hidden) return;
      clearTimeout(this._in);
      this._in = setTimeout(() => this._show(a), this.WAIT);
    },
    _leave() {
      clearTimeout(this._in);
      clearTimeout(this._out);
      this._out = setTimeout(() => this.hide(), this.GRACE);
    },
    hide() {
      clearTimeout(this._in); clearTimeout(this._out);
      this._gen = (this._gen || 0) + 1;
      const el = this._el;
      if (el && !el.hidden) motion.leave(el, () => { el.hidden = true; }, { dir: 'fade' });
      this._at = null;
    },
    _ensure() {
      if (this._el) return this._el;
      const el = this._el = document.createElement('div');
      el.id = 'deck-hover'; el.className = 'deck-hover'; el.hidden = true;
      el.setAttribute('role', 'dialog');
      el.addEventListener('pointerenter', () => clearTimeout(this._out));
      el.addEventListener('pointerleave', () => this._leave());
      el.addEventListener('focusout', e => { if (!el.contains(e.relatedTarget) && e.relatedTarget !== this._at) this._leave(); });
      el.addEventListener('keydown', e => {
        if (e.key !== 'Tab' || !this._at) return;
        // Inside the card Tab walks its own actions first.
        const own = Array.from(el.querySelectorAll('a[href], button')), i = own.indexOf(document.activeElement);
        if (own[i + (e.shiftKey ? -1 : 1)]) return;
        e.preventDefault();
        const at = this._at;
        // Back to the name, or on to what follows it in the list.
        const all = Array.from(document.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select,summary,[tabindex]:not([tabindex="-1"])'))
          .filter(x => x.offsetParent && !el.contains(x));
        const next = e.shiftKey ? at : all[all.indexOf(at) + 1];
        this._quiet = true;
        this.hide();
        if (next) next.focus();
        this._quiet = false;
      });
      document.body.appendChild(el);
      return el;
    },
    async _show(a) {
      const tr = a.closest('tr.deck-row'), list = MetaScope.decksList;
      const r = tr && list.pickRow(tr.dataset.archetype);
      if (!r || document.body.classList.contains('layer-open') || !a.isConnected) return;
      const el = this._ensure(), ui = MetaScope.ui, gen = this._gen = (this._gen || 0) + 1;
      const name = list.pickName(r), grain = list.state.mode === 'variant' ? 'variant' : 'family';
      this._at = a;
      el.setAttribute('aria-label', name + ', quick look');
      el.innerHTML = '<p class="dh-name">' + escapeHtml(name) + '</p>' +
        '<p class="dh-line">' + Number(r.usage_share || 0).toFixed(1) + '% of players \u00b7 ' + ui.winRate(r) + ' wins</p>' +
        '<div class="dh-body">' + ui.skeleton(6, 20) + '</div>' +
        '<a class="btn btn-ghost dh-open" href="/decks/' + encodeURIComponent(r.archetype) + '">Open deck</a>' + MetaScope.deck.actions(r.archetype);
      motion.stay(el);
      el.hidden = false;
      this._place(a);
      let d;
      try { d = await _quickDeck(r.archetype); }
      catch (e) {
        if (gen === this._gen) ui.errorState(el.querySelector('.dh-body'), 'the matchups', () => { this._at = null; this._show(a); });
        return;
      }
      if (gen !== this._gen) return;
      const calls = _namedCalls(d, grain);
      const rows = (title, got, cls, none) => '<p class="dh-h">' + title + '</p>' + (got.length ? '<ul>' + got.slice(0, 3).map(c =>
        '<li><span>' + escapeHtml(c.display_name || c.opponent) + '</span><b class="' + cls + '">' + c.win_rate.toFixed(0) + '%</b></li>').join('') + '</ul>'
        : '<p class="dh-none">' + none + '</p>');
      el.querySelector('.dh-body').innerHTML = rows('Beats', calls.best, 'dh-win', 'None clearly above even.') +
        rows('Costs it most', calls.worst, 'dh-lose', 'None clearly below even.') +
        (grain === 'variant' && ui.plainTag(r, list.state.stats) ? '<p class="dh-none">Matchups count every ' + escapeHtml(ui.deckName(r)) + ' version.</p>' : '');
      this._place(a);
    },
    // Right of the name, or left of it when there is no room; never off the screen.
    _place(a) {
      const el = this._el, at = a.getBoundingClientRect(), w = el.offsetWidth, h = el.offsetHeight;
      let left = at.right + 12;
      if (left + w > document.documentElement.clientWidth - 8) left = Math.max(8, at.left - w - 12);
      el.style.left = left + 'px';
      el.style.top = Math.max(8, Math.min(at.top - 16, window.innerHeight - h - 8)) + 'px';
    },
  };
  /* @end */

  // ---- The four most played decks, for a page that has nothing of its own to show (not found).
  MetaScope.mostPlayed = {
    async fill(id) {
      const box = document.getElementById(id), ui = MetaScope.ui;
      if (!box) return;
      let rows = [];
      try { rows = await api('/api/decks?division=' + getDivision() + '&merge=family', { timeoutMs: 45000 }) || []; }
      catch (e) { /* the find box and the places stay */ }
      rows = rows.filter(r => !ui.isUnknown(r.archetype)).sort((a, b) => b.usage_share - a.usage_share).slice(0, 4);
      if (!rows.length) { box.hidden = true; return; }
      const host = box.querySelector('[aria-busy]');
      host.removeAttribute('aria-busy');
      host.innerHTML = rows.map(r => '<a class="tile lit" data-does="go" data-vt="deck" data-art-colour="' + escapeHtml(r.archetype) + '" href="/decks/' + encodeURIComponent(r.archetype) + '">' +
        '<span class="art">' + (r.card_hint ? '<img class="arch-thumb arch-thumb-ph" alt=""' + cardImageAttrs(r.card_hint, r.card_image_url) + '>' : '') + '</span>' +
        '<span class="tile-text"><span class="tile-name"><span class="t-clip">' + escapeHtml(ui.deckName(r)) + '</span><i class="row-chev row-chev--go" aria-hidden="true"></i></span>' +
        '<span class="tile-num">' + Number(r.usage_share || 0).toFixed(1) + '%</span><span class="t-label">of players</span></span></a>').join('');
      fadeInImages(host);
    },
  };

  // ---- Find: decks first, then players, from any page
  MetaScope.finder = {
    DECKS: 6, PLAYERS: 8, PAUSE: 30, PICKS: 8,
    _picking: false, // "Which deck do you play?": a tap on a row pins it
    _ensure() {
      let el = document.getElementById('finder-sheet');
      if (el) return el;
      if (!document.getElementById('sheet-backdrop')) {
        const bd = document.createElement('div');
        bd.id = 'sheet-backdrop'; bd.className = 'sheet-backdrop'; bd.hidden = true;
        document.body.appendChild(bd);
      }
      el = document.createElement('div');
      el.id = 'finder-sheet'; el.className = 'sheet sheet--tall finder-sheet'; el.hidden = true;
      el.dataset.scope = 'none';
      el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-labelledby', 'finder-title');
      el.innerHTML = '<div class="sheet-head"><h3 class="sheet-title" id="finder-title" tabindex="-1">Find</h3>' +
        '<button type="button" class="sheet-close" aria-label="Close">×</button></div>' +
        '<div class="finder-box"><span class="input-wrap">' + MetaScope.icon('search') + '<input type="search" id="finder-q" data-does="filter" placeholder="Deck, player or event" aria-label="Deck, player or event" ' +
        'autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go" role="combobox" aria-controls="finder-results" aria-expanded="true" aria-autocomplete="list"></span></div>' +
        '<div class="sheet-body"><div id="finder-results" role="listbox" aria-label="Results"><div id="finder-events" role="group" aria-labelledby="finder-events-h" hidden></div><div id="finder-decks" role="group" aria-labelledby="finder-decks-h"></div>' +
        '<div id="finder-players" role="group" aria-labelledby="finder-players-h"></div></div></div>';
      document.body.appendChild(el);
      const input = el.querySelector('#finder-q');
      input.addEventListener('input', () => this._type());
      input.addEventListener('keydown', e => this._key(e));
      el.querySelector('#finder-results').addEventListener('pointermove', e => {
        const a = e.target.closest('[role="option"]');
        if (a) this._mark(a);
      });
      el.querySelector('#finder-results').addEventListener('click', e => {
        const b = e.target.closest('button[data-pin]');
        if (b) this._pin(b);
      });
      // Another pin, or its numbers: the second lines follow, the rows stay.
      MetaScope.mine.on(() => this._costs());
      document.addEventListener('md:mydeck', () => {
        if (el.hidden) return;
        el.querySelectorAll('.finder-pin').forEach(b => this._pinState(b));
        el.querySelectorAll('.finder-cost').forEach(c => { c.textContent = ''; });
        this._costs(true);
      });
      return el;
    },
    open(opener) { this._start(false, opener); },
    // The same sheet with one question: the deck you play. A tap pins it.
    pick(opener) { this._start(true, opener); },
    _start(picking, opener) {
      const el = this._ensure(), input = el.querySelector('#finder-q');
      if (el.hidden) {
        this._picking = picking;
        el.querySelector('#finder-title').textContent = picking ? 'Which deck do you play?' : 'Find';
        input.placeholder = picking ? 'Deck name' : 'Deck, player or event';
        input.setAttribute('aria-label', input.placeholder);
        el.querySelector('#finder-players').hidden = picking;
        el.querySelector('#finder-decks').innerHTML = '';
        input.value = '';
        // A new scope asks anew; the same scope is answered from memory.
        this._lists = null;
        this._type();
      }
      MetaScope.sheet.open('finder-sheet', opener);
      input.focus({ preventScroll: true });
    },
    _decksData() {
      if (!this._lists) {
        const div = getDivision(), ask = m => api('/api/decks?division=' + div + '&merge=' + m, { timeoutMs: 45000 });
        const mine = this._lists = Promise.all([ask('family'), ask('variant')]).then(([f, v]) => {
          const known = list => (list || []).filter(r => !MetaScope.ui.isUnknown(r.archetype));
          return { families: known(f), versions: known(v) };
        });
        mine.catch(() => { if (this._lists === mine) this._lists = null; });
      }
      return this._lists;
    },
    _type() {
      const el = this._ensure(), q = el.querySelector('#finder-q').value.trim();
      const gen = this._gen = (this._gen || 0) + 1;
      const signal = batch('finder'); // the last question is dropped
      clearTimeout(this._wait);
      this._go = false;
      this._decks(q, gen);
      if (this._picking) { this._asking = false; el.querySelector('#finder-events').hidden = true; return; }
      this._events(q, gen);
      const host = el.querySelector('#finder-players');
      if (MetaScope.ui.foldText(q).length < 2) {
        this._asking = false;
        host.innerHTML = this._head('players', 'Players', 'all divisions') + '<p class="finder-none">Type two letters of a name.</p>';
        this._mark();
        return;
      }
      this._asking = true;
      // Old names never answer a new question: they dim until theirs are in.
      if (host.querySelector('a')) host.classList.add('is-stale');
      else host.innerHTML = this._head('players', 'Players', 'all divisions') + MetaScope.ui.skeleton(3, 72);
      this._mark();
      this._wait = setTimeout(() => this._players(q, gen, signal), this.PAUSE);
    },
    _head(id, title, note) {
      return '<p class="finder-h" id="finder-' + id + '-h">' + title + '<span>' + escapeHtml(note) + '</span></p>';
    },
    _option(href, art, name, line) {
      return '<a class="item row-m finder-row" data-does="go" role="option" id="finder-opt-' + (this._n = (this._n || 0) + 1) + '" aria-selected="false" href="' + escapeHtml(href) + '">' + art +
        '<span class="item-content"><span class="item-title finder-name">' + name + '</span><span class="item-desc finder-line">' + line + '</span></span><span class="item-actions"><i class="row-chev row-chev--go" aria-hidden="true"></i></span></a>';
    },
    // One deck. Finding: the row opens it, the pin beside it makes it mine.
    // Picking: the row is the pin. The third line has its place before its words are in.
    _deckRow(r, art, line, grain) {
      const name = MetaScope.ui.deckName(r), key = escapeHtml(r.archetype), id = 'finder-opt-' + (this._n = (this._n || 0) + 1);
      const inside = art + '<span class="item-content"><span class="item-title finder-name">' + escapeHtml(name) + '</span><span class="item-desc finder-line">' + line + '</span>' +
        '<span class="item-desc finder-line finder-cost" data-deck="' + key + '" data-grain="' + grain + '"' + (MetaScope.ui.rankable(r) ? '' : ' data-few') + '></span></span>';
      const pin = ' data-pin="' + key + '" data-name="' + escapeHtml(name) + '"';
      if (this._picking) return '<button type="button" class="item row-m finder-row" data-does="pin" role="option" id="' + id + '" aria-selected="false"' + pin + '>' + inside + '</button>';
      return '<div class="finder-item" data-object="deck:' + key + '"><a class="item row-m finder-row" data-does="go" role="option" id="' + id + '" aria-selected="false" href="/decks/' + encodeURIComponent(r.archetype) + '">' + inside + '</a>' +
        '<button type="button" class="btn btn-secondary btn-lg finder-pin" data-does="pin"' + pin + '>Pin</button></div>';
    },
    _pinState(b) {
      const on = MetaScope.ui.myDeck.is(b.dataset.pin);
      b.setAttribute('aria-pressed', String(on));
      b.setAttribute('aria-label', on ? b.dataset.name + ' is my deck. Unpin it' : 'Pin ' + b.dataset.name + ' as my deck');
      b.title = on ? 'My deck. Press to unpin.' : 'Pin as my deck'; b.textContent = on ? 'Pinned' : 'Pin';
    },
    _pin(b) {
      const my = MetaScope.ui.myDeck, key = b.dataset.pin, name = b.dataset.name;
      if (!this._picking) {
        const on = my.is(key);
        my.set(on ? null : key, name);
        toast(on ? 'Unpinned' : name + ' is my deck now.', 'success');
        return;
      }
      // Back on the page first, then the change, so it is seen.
      MetaScope.sheet.close();
      setTimeout(() => {
        my.set(key, name);
        toast(name + ' is my deck now.', 'success');
        const card = document.querySelector('.insights-carousel-card'), go = document.querySelector('.mine-card .mine-facing');
        if (!card) return;
        if (go) go.focus({ preventScroll: true });
        const top = card.getBoundingClientRect().top - 120; // under the bars that stay
        if (top < 0) window.scrollBy({ top, behavior: motion.still() ? 'instant' : 'smooth' });
      }, motion.still() ? 0 : 200);
    },
    // The line that answers "what beats it", or with a pinned deck "how do I do against it".
    // It comes after the rows and moves nothing: its place is kept.
    async _costs(ask) {
      const el = document.getElementById('finder-sheet'), mine = MetaScope.mine;
      if (!el || el.hidden) return;
      const at = Array.from(el.querySelectorAll('.finder-cost')).filter(c => !c.textContent);
      const say = (c, text) => { if (text && c.isConnected && !c.textContent) { c.textContent = text; motion.land(c); } };
      if (mine.pin()) {
        const d = mine.get();
        if (!d) { if (ask) mine.ask(); return; }
        at.forEach(c => {
          const rows = ((c.dataset.grain === 'family' && d.signals_family) || d.signals || {}).all || [];
          const r = rows.find(x => x.opponent === c.dataset.deck);
          say(c, mine.pin().archetype === c.dataset.deck ? 'This is your deck' : r && r.mirror ? 'Your deck: mirror'
            : !r || r.games < 20 || r.win_rate == null ? 'Your deck: too few games' : 'Your deck: ' + Number(r.win_rate).toFixed(0) + '%');
        });
        return;
      }
      ['family', 'variant'].forEach(async grain => {
        const of = at.filter(c => c.dataset.grain === grain);
        if (!of.length) return;
        let all;
        try { all = await api('/api/matchup-costs?division=' + getDivision() + '&merge=' + grain, { timeoutMs: 45000 }) || {}; }
        catch (e) { return; } // an extra line: the rows are whole without it
        if (mine.pin()) return;
        of.forEach(c => {
          const low = all[c.dataset.deck];
          say(c, low ? 'Costs it most: ' + (low.display_name || low.name) + ' ' + Number(low.rate).toFixed(0) + '%'
            : low === undefined ? '' : 'few' in c.dataset ? 'Too few games to name a bad matchup' : 'No clear bad matchup');
        });
      });
    },
    async _decks(q, gen) {
      const host = document.getElementById('finder-decks'), ui = MetaScope.ui;
      const scope = () => getDivision() === 'all' ? 'all divisions' : getDivision().charAt(0).toUpperCase() + getDivision().slice(1);
      const head = () => this._head('decks', q ? 'Decks' : 'Most played decks', scope());
      if (!host.querySelector('.finder-row')) host.innerHTML = head() + ui.skeleton(q ? 3 : 5, 84);
      let data;
      try { data = await this._decksData(); }
      catch (e) {
        if (gen !== this._gen) return;
        host.innerHTML = head() + '<div class="finder-failed"></div>';
        ui.errorState(host.lastChild, 'the decks', () => this._type());
        return;
      }
      if (gen !== this._gen) return;
      const starts = r => (ui.foldText(ui.deckName(r)).indexOf(ui.foldText(q)) === 0 ? 0 : 1);
      const has = r => ui.matchesWords(r.archetype + ' ' + (r.display_name || ''), q);
      const versions = q ? data.versions.filter(has) : [];
      let found = data.families.slice();
      const families = new Set(found);
      if (q) {
        found = found.filter(has);
        const named = new Set(found.map(r => r.archetype));
        // A family answers for its plain list; its other versions follow as their own rows.
        found = found.concat(versions.filter(r => !named.has(r.archetype)));
        found.sort((a, b) => starts(a) - starts(b) || b.usage_share - a.usage_share);
      } else found.sort((a, b) => b.usage_share - a.usage_share);
      const shown = found.slice(0, this._picking ? this.PICKS : q ? this.DECKS : 5);
      host.innerHTML = head() + (shown.length ? '<div class="item-group rows rows--m finder-rows">' + shown.map(r => {
        const art = '<span class="item-media art" data-art-colour="' + escapeHtml(r.archetype) + '">' + (r.card_hint ? '<img class="arch-thumb arch-thumb-ph" alt=""' + cardImageAttrs(r.card_hint, r.card_image_url) + '>' : '') + '</span>';
        const share = Number(r.usage_share || 0);
        return this._deckRow(r, art, (share < 0.05 ? 'under 0.1' : share.toFixed(1)) + '% share, ' +
          (ui.rankable(r) ? Number(r.win_rate).toFixed(1) + '% wins' : 'few games'), families.has(r) ? 'family' : 'variant');
      }).join('') + '</div>' : '<p class="finder-none">No deck by that name</p>') +
        (this._picking ? '<a class="btn btn-secondary btn-xl finder-all" data-does="go" href="/decks?chip=all">Browse all decks first</a>' : q && found.length > shown.length ? '<a class="btn btn-secondary btn-xl finder-all" data-does="go" href="/decks?q=' + encodeURIComponent(q) +
          (versions.length > shown.length ? '&view=variants">See all ' + versions.length + ' versions' : '">See all ' + found.length + ' decks') + '</a>' : '');
      fadeInImages(host);
      host.querySelectorAll('.finder-pin').forEach(b => this._pinState(b));
      this._mark();
      this._enter();
      this._costs(true);
    },
    // "top 128", "Stuttgart" or "stuttgart top 128": who made the cut there, deck by deck.
    async _events(q, gen) {
      const host = document.getElementById('finder-events'), ui = MetaScope.ui, words = ui.foldText(q);
      const none = () => { host.hidden = true; host.innerHTML = ''; };
      if (words.length < 3) { none(); return; }
      let list;
      try {
        this._evs = this._evs || api('/api/settings/tournaments');
        list = await this._evs;
      } catch (e) { this._evs = null; if (gen === this._gen) none(); return; }
      if (gen !== this._gen) return;
      const lists = t => t.scrape_status === 'ok' && !(t.decklist_enrichment && t.decklist_enrichment.status === 'not_published');
      const found = (list || []).filter(t => lists(t) && ui.matchesWords(t.name + ' top 128 cut lists', q)).slice(0, 4);
      if (!found.length) { none(); return; }
      const div = getDivision() === 'all' ? 'masters' : getDivision();
      host.hidden = false;
      host.innerHTML = this._head('events', 'Top cut', div.charAt(0).toUpperCase() + div.slice(1)) + '<div class="item-group rows rows--m finder-rows">' + found.map(t =>
        this._option(MetaScope.deck.top(t.id, div), '<span class="finder-flag finder-cup" aria-hidden="true">' + MetaScope.icon('trophy') + '</span>', escapeHtml(ui.shortEvent(t.name)),
          escapeHtml(dayMonth(t.date)) + ' \u00b7 its top cut')).join('') + '</div>';
      this._mark();
      this._enter();
    },
    async _players(q, gen, signal) {
      const host = document.getElementById('finder-players'), ui = MetaScope.ui;
      const head = this._head('players', 'Players', 'all divisions');
      let groups;
      try { groups = await api('/api/players?group=1&name=' + encodeURIComponent(q), { timeoutMs: 20000, signal }); }
      catch (e) {
        if (gen !== this._gen) return;
        this._asking = false;
        host.classList.remove('is-stale');
        host.innerHTML = head + '<div class="finder-failed"></div>';
        ui.errorState(host.lastChild, 'the players', () => this._type());
        return;
      }
      if (gen !== this._gen) return; // a later question is on its way
      this._asking = false;
      host.classList.remove('is-stale');
      const found = groups || [], shown = found.slice(0, this.PLAYERS);
      host.innerHTML = head + (shown.length ? '<div class="item-group rows rows--m finder-rows">' + shown.map(g => {
        const last = g.rows[0], div = g.division ? g.division.charAt(0).toUpperCase() + g.division.slice(1) : '';
        const line = g.finishes > 1
          ? div + ' \u00b7 ' + g.finishes + ' events' + (g.best != null ? ', best ' + ui.place(g.best) : '')
          : div + (last.final_standing != null ? ' \u00b7 ' + ui.place(last.final_standing) : '') + ' \u00b7 ' + ui.shortEvent(last.tournament_name);
        return this._option('/players/' + last.id, '<span class="finder-flag" aria-hidden="true">' + countryFlag(g.country === 'UK' ? 'GB' : g.country) + '</span>',
          escapeHtml(g.name), escapeHtml(line));
      }).join('') + '</div>' : '<p class="finder-none">No player by that name</p>') +
        (found.length > shown.length ? '<a class="btn btn-secondary btn-xl finder-all" data-does="go" href="/players?name=' + encodeURIComponent(q) + '">See all players named like this</a>' : '');
      this._mark();
      this._enter();
    },
    _options() { return Array.from(document.querySelectorAll('#finder-results [role="option"]')).filter(a => !a.closest('.is-stale')); },
    // The marked row is the one Enter opens: the first, until the arrows move it.
    _mark(to) {
      const all = this._options(), at = to || all[0];
      document.querySelectorAll('#finder-results [role="option"]').forEach(a => {
        a.classList.toggle('is-active', a === at);
        a.setAttribute('aria-selected', String(a === at));
      });
      const input = document.getElementById('finder-q');
      if (at) input.setAttribute('aria-activedescendant', at.id); else input.removeAttribute('aria-activedescendant');
    },
    _key(e) {
      const all = this._options();
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!all.length) return;
        const i = all.findIndex(a => a.classList.contains('is-active'));
        const at = all[(i + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length];
        this._mark(at);
        at.scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        this._go = true;
        this._enter();
      }
    },
    // Enter before the answer is in waits for it, then opens the first.
    _enter() {
      if (!this._go) return;
      const at = document.querySelector('#finder-results a.is-active');
      // The deck list may still be on its way: a player must not jump the queue.
      const decksWaiting = !!document.querySelector('#finder-decks .skel-list');
      if (!at || decksWaiting) { if (!this._asking && !decksWaiting) this._go = false; return; }
      this._go = false;
      if (this._picking) { at.click(); return; }
      MetaScope.ui.layer.remember();
      MetaScope.go(at.getAttribute('href'), at);
    },
  };
  MetaScope.ui.layer.reopens('finder', 'open', 'finder-sheet', () => true);
  MetaScope.ui.layer.reopens('finder', 'pick', 'finder-sheet', () => true);
  document.addEventListener('click', e => {
    const b = e.target.closest && e.target.closest('[data-finder-open]');
    if (b) MetaScope.finder.open(b);
  });
  // A link to the deck table without this script; here it asks which deck is yours.
  // First in line (capture), so the page does not think it is being left.
  document.addEventListener('click', e => {
    const p = e.target.closest && e.target.closest('[data-finder-pick]');
    if (!p || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    MetaScope.finder.pick(p);
  }, true);
  // "/" or Ctrl and K, when the keys are not being typed into something.
  document.addEventListener('keydown', e => {
    const slash = e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey;
    const k = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && String(e.key).toLowerCase() === 'k';
    if ((!slash && !k) || e.defaultPrevented || e.repeat) return;
    if (e.target.closest && e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (MetaScope.ui.layer.top() || !document.querySelector('[data-finder-open]')) return;
    e.preventDefault();
    MetaScope.finder.open(document.activeElement);
  });

  /* @part deck */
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
        '<div id="card-sheet-build"></div><div id="card-sheet-body"></div></div>' +
        // Step (COMPONENT-LOGIC 2): icon buttons with the raised face on both sides of what moves; the place stands between them. A level swipe does the same.
        '<div class="sheet-footer cs-nav" id="card-sheet-nav" hidden>' +
        '<button type="button" class="btn btn-secondary btn-icon btn-lg" data-does="step" data-cs-step="-1" aria-label="Previous card"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg></button>' +
        '<span class="cs-pos t-label" id="card-sheet-pos"></span>' +
        '<button type="button" class="btn btn-secondary btn-icon btn-lg" data-does="step" data-cs-step="1" aria-label="Next card"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg></button>' +
        '<span class="sr-only" id="card-sheet-say" aria-live="polite"></span></div>';
      document.body.appendChild(el);
      this._bindNav(el);
      return el;
    },
    // o: {title, card: {name, set, number}, sub, subHtml, facts: [text], html, onBody}
    open(o, opener) {
      const cur = MetaScope.sheet._open, b = cur && cur.querySelector('.sheet-body');
      if (opener && opener.step != null) { this._stepped(o, opener); return; }
      // Read while the list is still on screen. Back from another page brings no
      // opener: the card's own row in the deck's list stands in for it.
      o.seq = this._seqOf(opener || (!cur && o.card && Array.from(document.querySelectorAll('#consensus-list .wall-open'))
        .filter(x => x.dataset.cardName === o.card.name && x.getClientRects().length).pop()));
      MetaScope.sheet._leaving = b ? b.scrollTop : null; // read before the repaint below
      this._paint(o);
      MetaScope.sheet.open('card-sheet', opener, () => this._paint(o));
    },
    _paint(o) {
      const el = this.ensure(), get = id => document.getElementById(id);
      get('card-sheet-title').textContent = o.title;
      this._paintNav(o.seq);
      const sub = get('card-sheet-sub');
      if (o.subHtml != null) sub.innerHTML = o.subHtml; else sub.textContent = o.sub || '';
      get('card-sheet-facts').innerHTML = (o.facts || []).filter(Boolean).map(f => '<p>' + escapeHtml(f) + '</p>').join('');
      get('card-sheet-body').innerHTML = o.html || '';
      get('card-sheet-body').onclick = o.onBody || null;
      // Deck page only: your count and how every list splits by copies.
      const build = get('card-sheet-build'), dd = MetaScope.deckDetail;
      build.innerHTML = o.card && dd && dd.state.detail && dd._cardBuild ? dd._cardBuild(o.card) : '';
      // A stepper that names the count itself needs no label beside it.
      const lab = build.querySelector('.cs-step-label'), step = build.querySelector('.cs-step-ctl');
      if (lab && step && /in your list/i.test(step.textContent)) lab.hidden = true;
      const art = get('card-sheet-art'), gen = (this._gen = (this._gen || 0) + 1);
      art.hidden = !o.card;
      art.className = 'cs-art'; art.innerHTML = '';
      if (o.card) {
        const hint = { card_name: o.card.name, card_set: o.card.set || null, card_number: o.card.number || null };
        // The card large, as the art system draws it: with a pointer it tilts and the light follows (art-cards.css), nothing moves under Reduce motion.
        if (MetaScope.art && MetaScope.art.card) {
          const big = MetaScope.art.card({ hint, name: o.card.name, w: 460, lazy: false, sheen: true, tilt: true });
          const pic = big.querySelector('img'); if (pic) pic.alt = o.card.name;
          art.appendChild(big);
        } else loadCardImage(hint, null, { crossOrigin: 'anonymous' }).then(res => {
          if (gen !== this._gen) return;
          if (!res.url) { art.classList.add('is-missing'); art.textContent = 'No picture yet'; return; }
          const img = new Image(245, 342);
          img.alt = o.card.name; img.src = res.url;
          art.appendChild(img);
        });
      }
      el.querySelector('.sheet-body').scrollTop = 0;
      if (MetaScope.deckDetail && MetaScope.deckDetail._cardHover) MetaScope.deckDetail._cardHover._hide();
    },
    // ----- previous and next, through the cards of the list it was opened from -----
    _seqOf(opener) {
      const host = opener && opener.closest && opener.closest('#consensus-list, #day2-delta-body, #featured-body, #individual-list, #card-view-cards, #player-decklist');
      if (!host) return null;
      const items = Array.from(host.querySelectorAll('[data-card-name]')).filter(el =>
        el.matches('.card-row, .gallery-thumb, .core-row, .bd-cell, .bd-open, .wall-open, .sbs-card') && !el.querySelector(':scope > .wall-open') && el.getClientRects().length);
      const i = items.indexOf(opener);
      return i < 0 || items.length < 2 ? null : { items, i };
    },
    _paintNav(seq) {
      const nav = document.getElementById('card-sheet-nav');
      if (!nav || !nav.querySelectorAll) return;
      this._seq = seq || null;
      nav.hidden = !seq;
      if (!seq) return;
      document.getElementById('card-sheet-pos').textContent = (seq.i + 1) + ' of ' + seq.items.length;
      nav.querySelectorAll('[data-cs-step]').forEach(b => {
        const d = Number(b.dataset.csStep), to = seq.i + d, there = to >= 0 && to < seq.items.length;
        if (!there) b.setAttribute('aria-disabled', 'true'); else b.removeAttribute('aria-disabled');
        const name = there && seq.items[to].dataset ? seq.items[to].dataset.cardName : '';
        b.setAttribute('aria-label', (d < 0 ? 'Previous card' : 'Next card') + (name ? ', ' + name : ''));
      });
    },
    step(d) {
      const seq = this._seq;
      if (!seq) return;
      const i = seq.i + d;
      if (i < 0 || i >= seq.items.length) { motion.refuse(document.querySelector('#card-sheet [data-cs-step="' + d + '"]')); return; }
      const el = seq.items[i], next = { items: seq.items, i };
      this._paintNav(next); // the count answers the press at once
      // Stands in for the opener: it says "same sheet, new card". Its nodeType keeps
      // it out of the note that brings a sheet back after another page.
      const token = { step: (this._steps = (this._steps || 0) + 1), seq: next, nodeType: 1, setAttribute() {}, removeAttribute() {} };
      const dd = MetaScope.deckDetail, row = el.closest('.flex-row[data-card-key], .bd-row[data-card-key]'), core = el.closest('.core-row');
      const key = !el.closest('#consensus-list, #featured-body') ? ''
        : row ? row.dataset.cardKey
        : core ? (core.matches('[data-bd-added]') ? core.dataset.bdCell : core.dataset.cardName + '|') : el.dataset.bdCell || el.dataset.cardKey;
      if (key && dd.state.detail) dd.openCardSheet(key, token);
      else this.fromRow(el, token);
    },
    _stepped(o, token) {
      const el = this.ensure();
      // Closed or passed by while the answer was on its way: leave things be.
      if (token.step !== this._steps || MetaScope.sheet._open !== el) return;
      o.seq = token.seq;
      const body = el.querySelector('.sheet-body');
      motion.size(body, () => this._paint(o));
      motion.land(body);
      MetaScope.sheet._redo = () => this._paint(o);
      MetaScope.sheet._note(el);
      MetaScope.sheet.dress(el, () => MetaScope.sheet.close());
      document.getElementById('card-sheet-say').textContent = o.title + ', ' + (o.seq.i + 1) + ' of ' + o.seq.items.length;
    },
    // Buttons, arrow keys, and a level swipe on the body. The drag that closes the
    // sheet lives on its head, so the two never meet.
    _bindNav(el) {
      if (!el.addEventListener) return;
      el.addEventListener('click', e => {
        const b = e.target.closest('[data-cs-step]');
        if (b) this.step(Number(b.dataset.csStep));
      });
      el.addEventListener('keydown', e => {
        if ((e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') || e.altKey || e.metaKey || e.ctrlKey || e.target.closest('input, select, textarea')) return;
        if (!this._seq) return;
        e.preventDefault();
        this.step(e.key === 'ArrowLeft' ? -1 : 1);
      });
      const body = el.querySelector('.sheet-body');
      let at = null;
      body.addEventListener('touchstart', e => {
        const t = e.touches[0];
        // Not from the screen edge, where the phone's own Back lives.
        at = e.touches.length === 1 && t.clientX > 24 && t.clientX < window.innerWidth - 24 && !e.target.closest('.bd-step, input, select')
          ? { x: t.clientX, y: t.clientY, top: body.scrollTop, time: e.timeStamp } : null;
      }, { passive: true });
      body.addEventListener('touchend', e => {
        const from = at, t = e.changedTouches[0];
        at = null;
        if (!from || !this._seq || body.scrollTop !== from.top) return;
        const dx = t.clientX - from.x, dy = t.clientY - from.y;
        if (Math.abs(dx) >= 60 && Math.abs(dx) > 2.5 * Math.abs(dy) && e.timeStamp - from.time < 600) this.step(dx < 0 ? 1 : -1);
      }, { passive: true });
    },
    // A row or thumbnail in a decklist. Extra facts come from the deck page.
    fromRow(row, opener) {
      // Only a list row or a picture counts copies; a change row (+12) does not.
      const name = row.dataset.cardName, q = row.querySelector('.qty-badge') || (row.classList.contains('flex-row') ? null : row.querySelector('.qty'));
      const n = q ? parseInt(q.textContent.replace(/[^0-9]/g, ''), 10) || 0 : 0;
      const dd = MetaScope.deckDetail;
      const facts = dd && dd.state.detail ? dd._cardFacts(name) : [];
      const set = row.dataset.cardSet, num = row.dataset.cardNumber;
      this.open({
        title: name, card: { name, set, number: num, type: row.dataset.cardType },
        sub: q ? (n ? n + (n === 1 ? ' copy' : ' copies') + ' in this list' : 'Not in this list') : '',
        facts: facts.concat(set ? [set + (num ? ' ' + num : '')] : []),
      }, opener || row);
    },
  };

  // ---------- Same 60: who else at the event ran exactly these cards ----------
  // No answer holds every list of an event. The server can say who runs a card, so
  // a few of the list's rarer cards narrow the field, and those left are read.
  MetaScope.sameList = {
    MAX: 10, READ: 60,
    _counts(cards) {
      const n = {};
      (cards || []).forEach(c => { const k = c.card_name + '|' + (c.card_type || 'Other'); n[k] = (n[k] || 0) + (Number(c.quantity) || 0); });
      return n;
    },
    // o: {deck, event, eventName, playerId, cards, rare: core counts by key}, or null.
    mount(box, o) {
      const total = o ? (o.cards || []).reduce((s, c) => s + (Number(c.quantity) || 0), 0) : 0;
      if (!o || !o.event || total !== 60) { box.innerHTML = ''; return; }
      const city = String(o.eventName || '').replace(/^(Regional|International) Championship\s+/, '').replace(/^World Championship.*/, 'Worlds');
      box.innerHTML = '<details class="same60"><summary>Same 60 at ' + escapeHtml(city || 'this event') + '</summary><div class="same60-body"></div></details>';
      const det = box.firstChild, host = det.querySelector('.same60-body');
      let asked = false;
      const ask = async () => {
        asked = true;
        host.innerHTML = MetaScope.ui.skeleton(3, 36);
        try {
          const found = await this.find(o);
          if (!det.isConnected) return;
          motion.size(host, () => { host.innerHTML = this._html(found, city); });
          motion.land(host);
        } catch (e) {
          if (det.isConnected) MetaScope.ui.errorState(host, 'these lists', ask);
        }
      };
      det.addEventListener('toggle', () => { if (det.open && !asked) ask(); });
    },
    async find(o) {
      const want = this._counts(o.cards), keys = Object.keys(want), core = o.rare || {};
      // Cards past the core first: they are the ones that set a list apart.
      keys.sort((a, b) => (want[b] - (core[b] || 0) > 0) - (want[a] - (core[a] || 0) > 0) || (core[a] || 0) - (core[b] || 0) || want[b] - want[a]);
      let left = null;
      for (const k of keys.slice(0, 8)) {
        const r = await api('/api/decks/' + encodeURIComponent(o.deck) + '/version-players?card=' + encodeURIComponent(k) +
          '&kind=' + (want[k] > 1 ? 'B' : 'A') + '&division=all&tournament_ids=' + encodeURIComponent(o.event));
        const ids = new Set((r.player_ids || []).map(String));
        left = left ? left.filter(id => ids.has(id)) : Array.from(ids).filter(id => id !== String(o.playerId));
        if (left.length <= 8) break;
      }
      const found = [], line = left || [];
      let read = 0;
      while (read < Math.min(line.length, this.READ) && found.length < this.MAX) {
        const some = await Promise.all(line.slice(read, read + 4).map(id => api('/api/players/' + encodeURIComponent(id), { timeoutMs: 45000 })));
        read += some.length;
        some.forEach(d => {
          const have = this._counts(d.decklist);
          if (Object.keys(have).length === keys.length && keys.every(k => have[k] === want[k])) found.push(d.player);
        });
      }
      return { players: found.slice(0, this.MAX).sort((a, b) => (a.final_standing || 1e9) - (b.final_standing || 1e9)),
        more: found.length > this.MAX || (found.length === this.MAX && read < line.length), unread: found.length < this.MAX && read < line.length ? read : 0 };
    },
    _html(found, city) {
      const n = found.players.length;
      if (!n) {
        return '<p class="same60-note">' + (found.unread ? 'None among the first ' + found.unread + ' close Day 2 lists.'
          : 'No other Day 2 list at ' + escapeHtml(city) + ' has these exact 60 cards.') + '</p>';
      }
      const div = d => d ? d.charAt(0).toUpperCase() + d.slice(1) : '';
      return '<p class="same60-note">' + (found.more ? 'The first ' + n + ' other Day 2 players' : n + (n === 1 ? ' other Day 2 player' : ' other Day 2 players')) + ' with these exact 60 cards' +
        (found.unread ? ', among the first ' + found.unread + ' close lists' : '') + '.</p><ul class="same60-list">' +
        found.players.map(p => '<li><a href="/players/' + Number(p.id) + '"><b>' + (p.final_standing ? '#' + Number(p.final_standing) : '') + '</b><span>' + escapeHtml(p.name || 'Unknown player') + '</span>' +
          '<span class="div-chip div-chip--' + escapeHtml(p.division || '') + '">' + escapeHtml(div(p.division)) + '</span></a></li>').join('') + '</ul>';
    },
  };
  /* @end */

  // ---------- Bottom sheet (side panel at 1024 px and up) ----------
  MetaScope.sheet = {
    _open: null, _opener: null, _bound: false,
    _under: [],   // sheets this one was opened from, oldest first
    _redo: null,  // repaints a sheet whose markup is shared (the card sheet)
    _bind() {
      if (this._bound) return;
      this._bound = true;
      const bd = document.getElementById('sheet-backdrop');
      if (bd) bd.addEventListener('click', () => this.close());
      document.addEventListener('pointerdown', e => {
        if (!this._open || this._open.contains(e.target) || e.target.id === 'sheet-backdrop' || this.isLive(this._open)) return;
        if (!window.matchMedia('(min-width: 1024px)').matches) return;
        if (e.clientX >= document.documentElement.clientWidth) return; // page scrollbar
        this.close();
      });
      // Beside a live page only a press on nothing closes the panel. On a click, not a
      // press, so that scrolling and marking text leave it alone; capture, before the page
      // redraws what was pressed.
      document.addEventListener('click', e => {
        if (e.button || !this.isLive(this._open) || !this._isEmpty(e)) return;
        const from = this._opener, y = window.scrollY;
        this._opener = null; // the page stays where it is, also when the row is off screen
        this.close();
        // The step back in the history would bring the scroll of the moment it opened.
        const hold = () => { if (Math.abs(window.scrollY - y) > 1) window.scrollTo({ top: y, behavior: 'instant' }); };
        if (_layerIgnorePop) window.addEventListener('popstate', () => { hold(); requestAnimationFrame(() => { hold(); requestAnimationFrame(hold); }); }, { once: true });
        if (from && from.isConnected && from.focus) from.focus({ preventScroll: true });
      }, true);
    },
    // Nothing to press, pick or read under the pointer.
    _isEmpty(e) {
      const t = e.target, sel = window.getSelection && String(window.getSelection());
      if (!t.closest || sel || t.closest('a, button, input, select, textarea, label, summary, img, svg, canvas, iframe, th, td, [role="button"], [role="gridcell"], [role="cell"], [role="rowheader"], [tabindex]:not([tabindex="-1"]), [onclick], .matrix-cell, .js-plotly-plot, .toast, .ds-tip, .sheet, .modal, [role="dialog"], [role="listbox"]')) return false;
      return !Array.from(t.childNodes).some(n => {
        if (n.nodeType !== 3 || !n.data.trim()) return false;
        const r = document.createRange();
        r.selectNodeContents(n);
        return Array.from(r.getClientRects()).some(b => e.clientX >= b.left - 2 && e.clientX <= b.right + 2 && e.clientY >= b.top - 2 && e.clientY <= b.bottom + 2);
      });
    },
    // A panel that leaves the page beside it live: no dark area, no focus trap, and
    // a press on a cell, link or text does not close it. Only where there is room for both.
    isLive(el) { return !!(el && el._live && window.matchMedia('(min-width: 1024px)').matches); },
    // `redo` repaints this sheet when Back returns to it. `live`: see isLive.
    open(id, opener, redo, live) {
      const el = document.getElementById(id);
      if (!el) return;
      if (!document.getElementById('sheet-backdrop')) {
        const bd = document.createElement('div');
        bd.id = 'sheet-backdrop'; bd.className = 'sheet-backdrop'; bd.hidden = true;
        document.body.appendChild(bd);
      }
      // A dialog written inside the page would take the page's widths.
      if (el.classList.contains('sheet--dialog') && el.parentNode !== document.body) document.body.appendChild(el);
      this._bind();
      el._live = !!live;
      if (this.isLive(el) && this._open === el && !this._under.length) { this._again(el, opener); return; }
      const from = this._open;
      const tall = from ? from.offsetHeight : 0;
      if (from && (from !== el || redo)) {
        const body = from.querySelector('.sheet-body');
        this._under.push({ el: from, redo: this._redo, focus: opener || document.activeElement, top: this._leaving != null ? this._leaving : body ? body.scrollTop : 0 });
        MetaScope.ui.layer.deeper(from, el, () => this.close(), () => this._goBack());
      }
      if (from && from !== el) this.close(true);
      else if (from && !redo) this._note(el);
      if (!this._opener) this._opener = opener || document.activeElement;
      this._open = el; this._redo = redo || null; this._leaving = null;
      if (!from) MetaScope.ui.layer.open(el, () => this.close(), this._opener);
      this._show(el, from ? 'deeper' : 'up', tall);
      // Beside a live page the focus stays where the reader works.
      const title = el.querySelector('.sheet-title');
      if (title && !this.isLive(el)) title.focus();
    },
    // The live panel is up and another row was pressed: new content, same panel, no
    // new step in the history. It goes back to the last row that filled it.
    // The same sheet with new content: Back from another page brings the new one.
    _note(el) {
      const rec = MetaScope.ui.layer.top(), step = rec && rec.el === el && rec.trail[rec.trail.length - 1];
      const again = step && MetaScope.ui.layer._take(el.id);
      if (again) step.again = again;
      return step ? rec : null;
    },
    _again(el, opener) {
      this._opener = opener || document.activeElement;
      const rec = this._note(el);
      if (rec) rec.opener = this._opener;
      this.dress(el, () => this.close());
      const body = el.querySelector('.sheet-body');
      if (body) { body.scrollTop = 0; motion.land(body); }
      motion.land(el.querySelector('.sheet-titles'));
    },
    // One step back: the sheet before this one, where the reader left it.
    back() { if (this._under.length) history.back(); else this.close(); },
    _goBack() {
      const was = this._under.pop(), now = this._open;
      if (!was) return;
      const tall = now.offsetHeight;
      if (now !== was.el) { now.classList.remove('is-open'); now.hidden = true; }
      this._open = was.el; this._redo = was.redo;
      MetaScope.ui.layer.shown(now, was.el);
      if (was.redo && now === was.el) was.redo();
      this._show(was.el, 'back', tall);
      const body = was.el.querySelector('.sheet-body');
      if (body) body.scrollTop = was.top;
      const f = was.focus && was.focus.isConnected && was.el.contains(was.focus) ? was.focus : was.el.querySelector('.sheet-title');
      if (f) f.focus({ preventScroll: true });
    },
    // how: 'up' from the page, 'deeper' from another sheet, 'back' to the one before.
    _show(el, how, tall) {
      const bd = document.getElementById('sheet-backdrop');
      motion.stay(el);
      if (bd) motion.stay(bd);
      el.classList.remove('is-open');
      el.dataset.enter = how || 'up';
      const live = this.isLive(el);
      el.classList.toggle('is-beside', live);
      if (live) el.removeAttribute('aria-modal'); else el.setAttribute('aria-modal', 'true');
      el.hidden = false;
      void el.offsetWidth;
      el.classList.add('is-open');
      if (bd) bd.hidden = false;
      document.body.classList.add('sheet-open');
      const closeBtn = el.querySelector('.sheet-close');
      if (closeBtn) closeBtn.onclick = () => this.close();
      this.dress(el, () => this.close());
      if (tall) motion.grow(el, tall);
      const head = el.querySelector('.sheet-head');
      let bk = head && head.querySelector('.sheet-back');
      if (head && !bk) {
        bk = document.createElement('button');
        bk.type = 'button'; bk.className = 'sheet-back btn btn-secondary btn-icon btn-lg'; bk.dataset.does = 'back'; bk.innerHTML = _icon('back');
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
      this._open = null;
      if (keepBackdrop) { el.hidden = true; return; }
      motion.leave(el, () => { el.hidden = true; });
      this._under = []; this._redo = null;
      const bd = document.getElementById('sheet-backdrop');
      if (bd) motion.leave(bd, () => { bd.hidden = true; });
      document.body.classList.remove('sheet-open');
      const opener = this._opener;
      this._opener = null;
      MetaScope.ui.layer.closed(el, { keepFocus: true });
      if (opener && opener.isConnected && opener.focus) opener.focus();
    },
    // What the numbers in a popup are measured on, in the words of the scope chip.
    scopeText() {
      const chip = document.getElementById('scope-chip-text');
      const days = !document.getElementById('day-tabs') && getDay() !== 'all' ? ' \u00b7 All days' : '';
      return document.body.dataset.scope === 'off' || !chip ? '' : chip.textContent.trim() + days;
    },
    // One head for every popup: title, the scope under it, close at the right,
    // and a grip to drag it shut on a phone. data-scope="none" leaves the scope out.
    dress(el, close) {
      const head = el.querySelector && el.querySelector('.sheet-head, .modal-head, .qr-modal-head');
      if (!head || !head.appendChild) return;
      head.classList.add('m-head');
      let line = head.querySelector('.sheet-scope');
      if (!line) {
        const title = head.querySelector('.sheet-title, h3');
        if (!title || !title.parentNode) return;
        const box = document.createElement('div');
        box.className = 'sheet-titles';
        title.parentNode.insertBefore(box, title);
        box.appendChild(title);
        line = document.createElement('p');
        line.className = 'sheet-scope';
        box.appendChild(line);
        // The close button sits beside the title, never inside a toolbar.
        const x = head.querySelector('.modal-toolbar [data-close]');
        if (x) head.insertBefore(x, box.nextSibling);
        title.tabIndex = -1; // the focus of every popup starts at its title
        const shut = head.querySelector('.sheet-close, [data-close], .qr-modal-close');
        if (shut) { shut.innerHTML = _icon('x'); shut.classList.add('btn', 'btn-secondary', 'btn-icon', 'btn-lg'); shut.classList.remove('btn-ghost', 'btn-sm'); shut.dataset.does = 'close'; } // one close for every popup, the kit's button
      }
      line.textContent = el.dataset.scope === 'none' ? '' : this.scopeText();
      line.hidden = !line.textContent;
      motion.drag(el, head, close);
    },
  };
  document.addEventListener('md:scope', () => {
    const top = MetaScope.ui.layer.top(), line = top && top.el.querySelector('.sheet-scope');
    if (line && top.el.dataset.scope !== 'none') { line.textContent = MetaScope.sheet.scopeText(); line.hidden = !line.textContent; }
  });

  /* @part deck */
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
      this._keepSkeleton();
      this.state.archetype = decodeURIComponent(document.getElementById('archetype-data').value);
      if (MetaScope.cardSheet) MetaScope.cardSheet.ensure();
      // The strip under the verdict always shows the division on screen, whoever
      // changed it (header tabs, phone sheet or the strip itself).
      const paintStrip = () => document.querySelectorAll('#division-strip .division-cell').forEach(c => {
        const on = c.dataset.division === getDivision();
        c.classList.toggle('active', on);
        c.classList.toggle('is-selected', on);
        c.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      if (document.addEventListener) {
        document.addEventListener('md:scope', paintStrip);
        document.addEventListener('md:coverage', () => { this.renderSample(); this._renderUnknownNote(); });
        document.addEventListener('md:mydeck', () => this.renderPin());
      }
      this._initPin();
      this._initCardView();
      this._initLists();
      this._initVersions();
      this._initShowAgain();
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
      foldsShareRow(document.querySelector && document.querySelector('.deck-columns'), ['day2-delta-details', 'deck-details-details'].map(id => document.getElementById(id)), '#day2-delta, #deck-details');

      // --- Verdict explanations, matchup sheet, player picker ---
      document.querySelectorAll('.verdict-tile[data-explain]').forEach(tile => {
        tile.addEventListener('click', () => this.openExplain(tile.dataset.explain, tile));
      });
      document.querySelectorAll('.grain-toggle .seg-btn').forEach(b => b.addEventListener('click', () => this.setGrain(b.dataset.grain)));
      this._paintGrain();
      const searchEl = document.getElementById('matchup-search');
      if (searchEl) searchEl.addEventListener('input', () => this.renderMatchupTable());
      this._initMatchups();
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

      this._initBuild();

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
          this._copyOut(text, cards.reduce((t, c) => t + (c.quantity || 0), 0), indivCopyBtn);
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
    // Your 60: the builder's own buttons. Copy and Save act on the list on screen.
    _initBuild() {
      const build = MetaScope.deckBuild;
      build.listen();
      const copy = document.getElementById('copy-consensus-btn'), save = document.getElementById('download-consensus-btn');
      const coreCopy = document.getElementById('copy-core-sheet'), coreSave = document.getElementById('download-core-sheet');
      if (coreCopy) coreCopy.addEventListener('click', () => { if (copy) copy.click(); });
      if (coreSave) coreSave.addEventListener('click', () => { if (save) save.click(); });
      if (copy) copy.addEventListener('click', async () => {
        const list = build.cards();
        if (!list.length) return;
        const n = build.total();
        try {
          await navigator.clipboard.writeText(this._toPtcgLiveText(list));
          // Say how much of the 60 was copied.
          [copy, coreCopy, n === 60 && document.getElementById('bd-go')].forEach(b => { if (b) motion.say(b, n === 60 ? 'Copied 60' : 'Copied ' + n + ' of 60'); });
          const foot = document.getElementById('bd-copy'); if (foot && !foot.hidden) motion.say(foot, 'Copied');
          toast(n === 60 ? 'Copied 60 cards' : 'Copied ' + n + ' of 60 cards', 'success');
        } catch (_) { toast('Could not copy. Copy it from here.', 'error'); MetaScope.copySheet.open(this._toPtcgLiveText(list), copy); }
      });
      if (save) save.addEventListener('click', () => {
        const cards = build.cards();
        if (cards.length) this._downloadDeckGallery(cards, this.state.archetype, null, save);
      });
      build.initLink();
    },
    _goNeighbor(dir) {
      const n = this.state.neighbors;
      if (!n) return;
      const target = dir === 'prev' ? n.prev : n.next;
      if (target) MetaScope.go('/decks/' + encodeURIComponent(target), document.getElementById('deck-' + dir + '-btn'));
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
      if (t) t.innerHTML = on ? 'Pinned' : 'Pin deck';
      b.setAttribute('aria-label', on ? 'My deck, pinned' : 'Pin as my deck');
      b.title = on ? 'This is your deck. Tap to unpin.' : 'Pin this as your deck on this device';
    },
    _renderUnknownNote() {
      const note = document.getElementById('unknown-deck-note');
      if (note) {
        const s = (this.state.detail || {}).summary || {};
        note.hidden = !this._isUnknown();
        if (!note.hidden) {
          const wait = this._waitingEvents();
          const day = d => { const t = new Date(String(d).slice(0, 10) + 'T00:00:00Z'); return isNaN(t) ? '' : t.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).replace('Sept', 'Sep'); };
          note.innerHTML = '<section class="card ds-c5"><h2 class="ds-h2">This is not a deck.</h2><p>' + (s.player_count ? MetaScope.ui.num(s.player_count) + ' players' : 'Some players') +
            ' have results but no published list' + MetaScope.ui.unlistedWhere(s.player_count || 0) +
            '. They get no tier, trend or matchups here, and they move to their real decks once lists are out.</p>' +
            '<div class="card-foot ds-actions"><a class="btn" href="/decks?chip=all">All decks</a></div></section>' +
            (wait.length ? '<section class="card ds-c7"><h2 class="ds-h2 wait-h">Events waiting on lists</h2><ul class="wait-list">' + wait.map(e => '<li><span><b>' + escapeHtml(e.city) + '</b>' +
              '<small>' + escapeHtml((e.date ? day(e.date) + ' \u00b7 ' : '') + e.text) + '</small></span>' +
              (e.id ? '<a class="btn btn-ghost" href="/players?t=' + encodeURIComponent(e.id) + '" aria-label="See the standings of ' + escapeHtml(e.city) + '">See the standings</a>' : '') + '</li>').join('') + '</ul></section>' : '');
        }
      }
    },
    // Events of this scope with no lists, or only some. Biggest gap first.
    _waitingEvents() {
      const st = MetaScope.state, ids = st.tournamentIds, city = n => String(n || '').replace(/^(Regional|International|World) Championship\s+/i, '');
      const inScope = t => ids && ids.size ? ids.has(t.id) : st.last6w ? (st.last6wIds || []).includes(t.id) : t.is_meta_current;
      const known = (st.events || []).filter(t => (t.lists === 'none' || t.lists === 'some') && inScope(t));
      if (known.length) return known.map(t => ({ id: t.id, city: city(t.city || t.name), date: t.date, text: MetaScope.ui.eventNote(t).text }))
        .filter(e => e.text !== 'no players in this division');
      // A server that does not say how far the lists are: the events it leaves out.
      return (st.unpublished || []).map(e => ({ id: e.id, city: city(e.city || e.name), date: e.date,
        text: MetaScope.ui.num(e.players) + ' players' + (e.status === 'partial' ? ', some lists in' : ', no lists yet') }));
    },
    // One short line in the hero; the full sentence lives in the explain sheet.
    async renderSample() {
      const el = document.getElementById('deck-sample');
      if (!el || !MetaScope.ui) return;
      const division = getDivision(), gen = this._loadGen;
      const current = () => gen === this._loadGen && division === getDivision();
      try {
        const f = await api('/api/field-summary?division=' + division + '&merge=family');
        if (!f || !current()) return;
        if (el.classList.contains('is-stale')) MetaScope.ui.land(el);
        this.state.field = f;
        this._paintSample();
        if (f.events) this.renderViz();
      } catch (e) { if (current()) { el.textContent = '\u00a0'; MetaScope.ui.stale(el, false); } }
    },
    _paintSample() {
      const el = document.getElementById('deck-sample'), f = this.state.field;
      if (!el || !f || !MetaScope.ui) return;
      const n = MetaScope.ui.num;
      if (!f.events) { el.textContent = ''; return; } // the page below says why
      const line = cut => n(f.events) + (f.events === 1 ? ' event' : ' events') + ' \u00b7 ' + n(f.total_players) + ' players' +
        (cut && f.cut_rule ? ' \u00b7 ' + f.cut_rule + ' cut' : '') + (f.thin ? ' \u00b7 thin sample' : '') +
        // A day picked on the dashboard does not apply here: say so.
        (getDay() !== 'all' && !document.getElementById('day-tabs') ? ' \u00b7 all days' : '');
      el.textContent = line(true);
      // One line only. Where a warning needs the room, the full numbers name the cut.
      if (el.offsetHeight && el.offsetHeight > 1.5 * parseFloat(getComputedStyle(el).lineHeight)) el.textContent = line(false);
      el.classList.toggle('is-thin', !!f.thin);
      // Nothing to call: the best finish anyone had with it is the news.
      const best = this._nothingToCall() ? this._bestFinish() : '';
      if (best && el.insertAdjacentHTML) el.insertAdjacentHTML('beforeend', '<span class="dvh-best">Best: ' + escapeHtml(best) + '</span>');
    },
    _nothingToCall() {
      const d = this.state.detail;
      return !!d && !this._isUnknown() && !!(d.summary || {}).player_count && !this._namedMatchups().some(r => r.eligible);
    },
    // "212th, Stuttgart", in the division on screen.
    _bestFinish() {
      const div = getDivision();
      const p = ((this.state.detail || {}).players || [])
        .filter(x => (div === 'all' || x.division === div) && Number(x.final_standing) > 0)
        .sort((a, b) => Number(a.final_standing) - Number(b.final_standing))[0];
      if (!p) return '';
      const k = Number(p.final_standing), t = k % 100;
      const end = t > 10 && t < 14 ? 'th' : ['th', 'st', 'nd', 'rd'][k % 10] || 'th';
      return k.toLocaleString('en-US') + end + ', ' + String(p.tournament_name || '').replace(/^(Regional|International|World) Championship\s+/i, '');
    },
    // Under 70% of the field behind it, the first tile says so itself.
    _thinField(v) { return v.weighted !== false && v.field_coverage != null && v.field_coverage < 70; },
    openExplain(key, opener) {
      const v = (this.state.detail || {}).verdict || {}, ui = MetaScope.ui;
      const cov = document.getElementById('explain-coverage'), sum = (this.state.detail || {}).summary || {}, few = Number(sum.games) > 0 && !ui.rankable(sum);
      if (cov) {
        cov.hidden = v.field_coverage == null && !few;
        cov.textContent = few ? 'With ' + this._playersText(sum.player_count) + ' and ' + ui.num(sum.games) + (Number(sum.games) === 1 ? ' game' : ' games') + ' the tile shows the record. A rate stands there from 30 players and 100 games on. Until then it is in The full numbers, with its likely range.' : v.field_coverage == null ? '' : (this._thinField(v) ? 'Thin: covers ' : 'Covers ') + Math.round(v.field_coverage) +
          '% of the field. The rest are decks it has met too few times to count.';
      }
      const now = document.getElementById('explain-trend-now'), t = v.trend || {};
      if (now) {
        const ok = t.recent_share != null && t.baseline_share != null && !this._isUnknown();
        now.hidden = !ok && !t.note;
        now.textContent = ok ? 'Now ' + ui.pct(t.recent_share) + ', against ' + ui.pct(t.baseline_share) + ' in the earlier events.' : t.note || '';
      }
      // The tile's own story first, its explanation after it.
      if (MetaScope.deckStory) MetaScope.deckStory.tile(this, key);
      MetaScope.sheet.open('verdict-sheet', opener);
      document.querySelectorAll('#verdict-sheet .explain').forEach(s => s.classList.toggle('is-asked', s.id === 'explain-' + key));
      const body = document.querySelector('#verdict-sheet .sheet-body');
      if (body) body.scrollTop = 0;
    },
    _shortEvent(name) {
      return String(name || '').replace(/^(Regional|International|World) Championships?\s+/i, '');
    },
    _setHead(sectionId, text, sub) {
      const h = document.querySelector('#' + sectionId + ' .headline');
      if (h) { h.textContent = text || ''; h.hidden = !text; }
      const hs = document.querySelector('#' + sectionId + ' .headline-sub');
      if (hs) { hs.textContent = sub || ''; hs.hidden = !sub; }
    },
    renderHeadlines() {
      const eyebrow = document.querySelector('#matchup-signals .section-title .eyebrow');
      if (eyebrow && eyebrow.querySelector) {
        let by = eyebrow.querySelector('.eyebrow-by');
        if (!by) { by = document.createElement('small'); by.className = 'eyebrow-by'; by.textContent = 'by version'; eyebrow.appendChild(by); }
        by.hidden = !((this.state.detail || {}).signals_family && this._grain() === 'variant');
      }
      const hl = (this.state.detail || {}).headlines || {};
      this._setHead('matchup-signals', (this._grain() === 'variant' && 'matchups_versions' in hl ? hl.matchups_versions : hl.matchups) || this._noCall(), hl.matchups_sub);
      this._setHead('build-section', this._buildTitle());
      const wide = (this.state.detail || {}).choices_scope;
      this._setHead('version-section', wide ? 'Across all ' + wide.display_name + ' decks' : hl.version);
      this._setHead('featured-lists', hl.lists);
    },
    // Under the number of lists the server writes a headline for, the card still says what to do.
    _fewLists() {
      const s = (this.state.detail || {}).consensus_summary || {}, n = Number(s.total_lists) || 0;
      return n && n < 30 && s.baseline_card_count ? 'Few lists yet: start from these ' + s.baseline_card_count + ' cards.' : '';
    },
    // The server writes a headline from two clear matchups up. With fewer the card names the
    // one that is clear, or says that none is, so its head is never a lone switch.
    _noCall() {
      if (this._isUnknown() || !this._namedMatchups().length) return '';
      const sg = this._signals(), name = r => r.display_name || r.opponent, fav = sg.favorable || [], unf = sg.unfavorable || [];
      const f = fav.find(r => r.clear), u = unf.find(r => r.clear);
      if (f && u) return 'Beats ' + name(f) + ', struggles against ' + name(u) + '.';
      if (f || u) return (f ? 'Beats ' : 'Struggles against ') + name(f || u) + '; no other matchup is clear yet.';
      return 'No matchup is clear yet' + (unf.length ? '; ' + name(unf[0]) + ' looks hardest.' : fav.length ? '; ' + name(fav[0]) + ' looks best.' : '.');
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
        const games = Number(x.games) || 0, ui = MetaScope.ui;
        // Under the floor of a ranking a rate reads as a verdict: the record stands there, with its players.
        const few = x.players == null ? games < 30 : !ui.rankable(x);
        if (!games) txt.innerHTML = '<b class="ds-val is-none">\u2014</b><span class="ds-lab">no lists yet</span>';
        else if (few) txt.innerHTML = '<b class="ds-val is-record' + (this._recordText(x).length > 7 ? ' is-long' : '') + '">' + (x.players == null ? '\u2014' : this._recordText(x)) + '</b><span class="ds-lab">' + (x.players == null ? games + ' games' : this._playersText(x.players)) + '</span>';
        else txt.innerHTML = '<b class="ds-val">' + Number(x.win_rate).toFixed(1) + '%</b>' +
          // The rate drawn on one 45 to 60 scale, with a tick at 50.
          '<span class="ds-track" aria-hidden="true" title="Win rate on a scale from 45 to 60%"><i class="div-cell-bar--' + cell.dataset.division + '" style="width:' +
          Math.max(3, Math.min(100, (Number(x.win_rate) - 45) / 15 * 100)).toFixed(1) + '%"></i><u style="left:33.33%"></u></span>' +
          '<span class="ds-lab">' + Number(x.usage_share).toFixed(1) + (this._isUnknown() ? '% of players' : '% of field') + '</span>';
      });
    },
    _recordText(r) { return [r.wins, r.losses, r.ties].map(n => Number(n) || 0).join('-'); },
    _playersText(n) { return MetaScope.ui.num(n) + (Number(n) === 1 ? ' player' : ' players'); },
    // Phone: the two sides of the matchups in the head, the same clear rows in the
    // same order as the list under it.
    renderBeats() {
      const p = document.getElementById('deck-beats');
      if (!p) return;
      const sg = this._isUnknown() || !this._namedMatchups().length ? {} : this._signals('family');
      const say = (word, rows) => {
        const top = (rows || []).filter(r => r.clear).slice(0, 2);
        return top.length ? '<span class="beats-side"><span>' + word + '</span> ' + top.map((r, i) => '<span class="beats-one"><button type="button" class="beats-go" aria-haspopup="dialog" data-opp="' + escapeHtml(r.opponent) + '">' + escapeHtml(r.display_name || r.opponent) +
          ' <b class="' + (r.bucket === 'favorable' ? 'is-fav' : 'is-unfav') + '">' + Number(r.win_rate).toFixed(0) + '%</b></button>' + (i < top.length - 1 ? ',' : '') + '</span>').join(' ') + '</span>' : '';
      };
      const text = [say('Beats', sg.favorable), say('Loses to', sg.unfavorable)].filter(Boolean).join(' ');
      const there = !!(this.state.detail || {}).summary;
      p.classList.toggle('is-waiting', !there);   // two lines are held only while the numbers are on their way
      p.innerHTML = text || (there ? 'No matchup is clear yet.' : '&nbsp;');
      p.onclick = e => { const b = e.target.closest('[data-opp]'); if (b) this.openPair(b.dataset.opp, b, null, 'family'); };
    },
    _signalRow(r) {
      const arrow = r.few ? '' : r.bucket === 'favorable' ? '\u25B2 ' : r.bucket === 'unfavorable' ? '\u25BC ' : '\u25B6 ';
      return MetaScope.signalRow({
        cls: r.few ? 'even' : r.bucket, thin: r.thin && !r.few, extraClass: r.few ? 'signal-row--thin' : '', name: r.display_name || r.opponent, href: '/decks/' + encodeURIComponent(r.opponent),
        rateText: arrow + Number(r.win_rate).toFixed(1) + '%', barPct: MetaScope.barPct(r.win_rate),
        meta: Number(r.games).toLocaleString('en-US') + (Number(r.games) === 1 ? ' game' : ' games') + ' \u00b7 ' + this._facesText(this._faces(r)),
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
        deck: this.state.archetype, deckName: this._name(), opponent: opponent, merge: 'family', hint: d.card_hint, image: d.card_image_url,
        exact: grain === 'variant',
        cards: r && d.card_lift_available ? () => this.openCardSheet(null, opener, opponent, grain) : null,
        cardsAsk: () => api(this._liftUrl('opponent=' + encodeURIComponent(opponent), grain)),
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
    renderRounds() { motion.bars(document.getElementById('rounds-strip'), () => this._renderRounds()); },
    _renderRounds() {
      const host = document.getElementById('rounds-strip');
      const sub = document.querySelector('#matchup-signals .headline-sub');
      if (!host || !this.state.detail) return;
      const nobody = !((this.state.detail.summary || {}).player_count);
      const p = this.state.detail.projection, segs = p && !nobody && !this._isUnknown() ? this._roundSegs() : [];
      // A projection that rests on no matchup at all is not one.
      const blind = segs.length && segs.every(x => x.mirror || x.k === 'guess');
      this._paintWins(segs.length && !blind ? p : null);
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
      const key = (k, label) => sum(k) >= 0.05 ? '<li><i class="' + (k === 'guess' ? 'is-soft' : 'rseg--' + k) + '"></i>' + label + ' <b>' + sum(k).toFixed(1) + '</b></li>' : '';
      const unit = 'Each number under the bar is how many of the ' + p.rounds + ' rounds you meet such decks';
      host.innerHTML =
        '<div class="rounds-head"><h3>Your ' + p.rounds + ' rounds</h3>' +
          (blind ? '<p>too few games to project</p></div>'
            : '<p>about <b>' + p.expected_wins.toFixed(1) + ' wins</b></p></div>') +
        '<div class="rounds-track"><div class="rounds-bar" role="group" aria-label="Who you meet in ' + p.rounds + ' rounds, widest first within each colour">' +
          segs.map((x, i) => '<button type="button" class="rseg rseg--' + (x.mirror ? 'mirror' : x.k) + (x.soft ? ' is-soft' : '') + '" data-i="' + i + '" tabindex="' + (i ? -1 : 0) + '"' +
            ' style="width:' + (x.n / total * 100).toFixed(3) + '%" title="' + escapeHtml(tip(x)) + '" aria-label="' + escapeHtml(tip(x)) + '"><span>' + escapeHtml(x.name) + '</span></button>').join('') +
        '</div><button type="button" class="rounds-all" aria-haspopup="dialog" aria-label="Who you will meet in ' + p.rounds + ' rounds"></button></div>' +
        '<div class="rounds-rule" style="--n:' + p.rounds + '" aria-hidden="true"></div>' +
        '<div class="rounds-foot">' +
        '<ul class="rounds-key" title="' + unit + '" aria-label="' + unit + '"><li class="rounds-unit">Rounds:</li>' + key('unfavorable', 'Loses') + key('even', 'Even') + key('favorable', 'Wins') + key('guess', 'Few games') + '</ul>' +
        (blind ? '' : this._winsLine(p)) + '</div>';
      const wins = host.querySelector('.wins-line');
      if (wins) wins.onclick = () => this.openWinsSheet(wins);
      const bar = host.querySelector('.rounds-bar');
      const btns = Array.from(bar.querySelectorAll('.rseg'));
      // A name is printed only where all of it fits.
      const fit = () => btns.forEach(b => { const t = b.firstChild; t.classList.remove('is-out'); t.classList.toggle('is-out', t.offsetWidth > b.clientWidth - 6); });
      fit();
      // Eighteen slices are too thin for a thumb: there the one button over them
      // is the only target, for a finger and for a keyboard alike.
      const all = host.querySelector('.rounds-all');
      all.onclick = () => this.openRoundSheet(all);
      if (all.offsetHeight) btns.forEach(b => { b.tabIndex = -1; });
      if (this._roundsObs) this._roundsObs.disconnect();
      if (window.ResizeObserver) { this._roundsObs = new ResizeObserver(fit); this._roundsObs.observe(bar); }
      bar.onclick = e => {
        const b = e.target.closest('.rseg');
        // Beside the blocks: the whole day as a list.
        if (!b) { this.openRoundSheet(btns[0]); return; }
        const x = segs[Number(b.dataset.i)];
        // Too thin to have meant that one: every matchup of its colour. A key
        // press (detail 0) already sits on one block.
        const thin = e.detail && b.offsetWidth < 24 && !x.mirror;
        if (x.pooled || thin) this.openMatchupSheet(b, { unfavorable: 'struggles', even: 'even', favorable: 'wins', guess: 'thin' }[x.k]);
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
    // ---------- How the wins spread ----------
    // "3 to 6", the stretch most runs end in.
    _likely(p) { return p.likely_low === p.likely_high ? String(p.likely_low) : p.likely_low + ' to ' + p.likely_high; },
    _winsBars(p, cls, max) {
      const top = Math.max.apply(null, p.dist) || 1;
      return '<span class="' + cls + '">' + p.dist.map((v, k) => '<i' + (k >= p.likely_low && k <= p.likely_high ? ' class="is-likely"' : '') +
        ' style="height:' + Math.max(1, v / top * max).toFixed(1) + 'px"></i>').join('') + '</span>';
    },
    // One button: the sentence, and the same runs as ten small bars.
    _winsLine(p) {
      if (!(p.dist || []).length || p.likely_low == null) return '';
      const rough = p.coverage != null && p.coverage < 70;
      const text = (rough ? 'Rough: most runs ' : 'Most runs: ') + this._likely(p) + ' wins';
      const axis = p.dist.map((v, k) => (k % 3 === 0 && (k === p.rounds || p.rounds - k > 1)) || k === p.rounds ? k : '');
      return '<button type="button" class="wins-line" aria-haspopup="dialog" aria-label="' + text + ' of ' + p.rounds + '. Show how the wins spread.">' +
        '<span class="wins-text">' + text + '</span>' +
        '<span class="wins-plot" aria-hidden="true">' + this._winsBars(p, 'wins-bars wins-bars--small', 24) + this._winsBars(p, 'wins-bars wins-bars--wide', 44) +
        '<span class="wins-axis">' + axis.map(k => '<b>' + k + '</b>').join('') + '</span></span></button>';
    },
    // The sheet is filled with the deck, so Back can bring it up again as it was.
    _paintWins(p) {
      const host = document.getElementById('wins-body');
      if (!host) return;
      if (!p || !(p.dist || []).length || p.likely_low == null) { host.innerHTML = ''; return; }
      const s = (this.state.detail || {}).summary || {}, n = p.rounds;
      // As a record. The average counts a tie as half a win, so ties come out of
      // both sides; the three are rounded so that they add up to the day.
      const t = n * (Number(s.games) ? Number(s.ties || 0) / Number(s.games) : 0);
      const w = Math.max(0, p.expected_wins - t / 2), raw = [w, Math.max(0, n - w - t), t];
      const rec = raw.map(Math.floor);
      raw.map((v, i) => [v - rec[i], i]).sort((a, b) => b[0] - a[0]).slice(0, Math.max(0, n - rec[0] - rec[1] - rec[2])).forEach(x => { rec[x[1]] += 1; });
      const say = (v, one, many) => v + ' ' + (v === 1 ? one : many);
      const tens = Math.round(p.likely_share * 10);
      const pct = v => v < 0.005 ? '<1%' : Math.round(v * 100) + '%';
      const top = Math.max.apply(null, p.dist) || 1;
      const measured = p.low === p.high ? 'The average is measured well: ' + p.low.toFixed(1) + '.'
        : p.high - p.low <= 0.4 ? 'The average is measured well: ' + p.low.toFixed(1) + ' to ' + p.high.toFixed(1) + '.'
          : 'The average itself is less certain: ' + p.low.toFixed(1) + ' to ' + p.high.toFixed(1) + '.';
      host.innerHTML =
        '<div class="wins-chart" role="img" aria-label="Share of runs by wins: ' + p.dist.map((v, k) => k + ' wins ' + pct(v)).join(', ') + '">' +
          p.dist.map((v, k) => '<span class="' + (k >= p.likely_low && k <= p.likely_high ? 'is-likely' : '') + '"><small>' + pct(v) + '</small><i style="height:' + Math.max(1, v / top * 120).toFixed(1) + 'px"></i><b>' + k + '</b></span>').join('') +
        '</div><p class="wins-unit">Wins in ' + n + ' rounds, and the share of runs that end there</p>' +
        '<p class="wins-lead">Out of 10 runs, about ' + tens + ' end with ' + this._likely(p) + ' wins.</p>' +
        '<p>As a record: about ' + say(rec[0], 'win', 'wins') + ', ' + say(rec[1], 'loss', 'losses') + ' and ' + say(rec[2], 'tie', 'ties') + '. The ' + p.expected_wins.toFixed(1) + ' counts a tie as half a win.</p>' +
        '<p>This is luck alone, for an average player of this deck. ' + measured + '</p>' +
        '<p>Every round is drawn from the whole field. In a real event you meet players with your record.</p>' +
        (p.coverage != null && p.coverage < 70 ? '<p>Only ' + Math.round(p.coverage) + '% of this field has enough games against this deck, so read it as a hint.</p>' : '') +
        '<p class="wins-note">In the Your ' + n + ' rounds bar, each number under it is how many of the ' + n + ' rounds you meet such decks.</p>';
    },
    openWinsSheet(opener) { MetaScope.sheet.open('wins-sheet', opener); },
    // The mirror is the whole deck against itself, whichever view is on.
    _mirrorPair() {
      const rows = (this._signals('family').all || []).filter(r => r.mirror), one = rows.length === 1 ? rows[0] : null;
      const f = this._namedMatchups().filter(r => r.mirror).reduce((n, r) => n + this._faces(r), 0);
      return { mirror: true, exact: false, opponent: this.state.archetype, games: this._signals('family').mirror_games || 0,
        ties: one && one.wins == null ? one.ties : null, faces: MetaScope.ui.faces(f) + ' of ' + this._rounds() + ' rounds' };
    },
    renderSignals() { return motion.swap('#signals-body', () => this._renderSignals(), '.signal-row'); },
    _renderSignals() {
      const body = document.getElementById('signals-body');
      if (!body) return;
      const d = this.state.detail || {};
      const sg = this._signals();
      const all = this._namedMatchups();
      const cols = document.querySelector('.deck-columns');
      if (cols && cols.classList) {
        const was = cols.classList.contains('is-nocall'), now = this._nothingToCall();
        cols.classList.toggle('is-nocall', now);
        // The real lists take the place on top: neither card is seen travelling,
        // both fade in where they now stand.
        if (now && !was && window.requestAnimationFrame) {
          const cards = ['matchup-signals', 'best-lists'].map(id => document.getElementById(id)).filter(c => c && c.style);
          cards.forEach(c => { c.style.visibility = 'hidden'; });
          requestAnimationFrame(() => requestAnimationFrame(() => cards.forEach(c => { c.style.visibility = ''; motion.land(c); })));
        }
      }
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
      // Printed: up to 8 rows a side, then the close ones, then those with few
      // games. _fitSignals() shows as many as the card has room for.
      const say = { struggles: ['Where it struggles', 'costs most first', 'win rate, line at 50%', 'No deck beats this one often enough to call yet.'],
        wins: ['Where it wins', 'helps most first', 'its win rate', 'No clear favourable matchups yet.'],
        even: ['Close to even', 'most met first', 'its win rate'], few: ['Few games', 'a hint, not a call', 'its win rate'] };
      const group = (k, rows) => !rows.length && !say[k][3] ? '' : '<div class="signal-group" id="signals-' + k + '">' +
        '<h3 class="signal-group-label signal-group-label--rows"><span>' + say[k][0] + '<small> \u00b7 ' + say[k][1] + '</small></span><span class="signal-hint">' + say[k][2] + '</span></h3>' +
        (rows.length ? rows.map(r => this._signalRow(r)).join('') : '<p class="signal-empty">' + say[k][3] + '</p>') + '</div>';
      const few = all.filter(r => !r.eligible && !r.mirror && r.games > 0 && r.win_rate != null).map(r => Object.assign({}, r, { few: true }));
      body.innerHTML =
        group('struggles', (sg.unfavorable || []).slice(0, 8)) + group('wins', (sg.favorable || []).slice(0, 8)) +
        group('even', all.filter(r => r.eligible && !r.mirror && r.bucket === 'even').slice(0, 8)) + group('few', few.slice(0, 12)) +
        '<div class="ds-actions signals-actions">' +
        '<button class="btn btn-ghost" id="matchups-see-all" type="button">See all ' + all.length + ' matchups</button>' +
        '<button class="btn btn-ghost" id="round-by-round" type="button">Who you will meet</button>' +
        '</div>';
      this._fitSignals();
      if (!this._signalsObs && window.ResizeObserver && body.addEventListener) { this._signalsObs = new ResizeObserver(() => this._fitSignals()); this._signalsObs.observe(body); }
      this._pairLinks(body);
      const btn = document.getElementById('matchups-see-all');
      if (btn) btn.addEventListener('click', () => this.openMatchupSheet(btn, 'all'));
      const rbtn = document.getElementById('round-by-round');
      if (rbtn) rbtn.addEventListener('click', () => this.openRoundSheet(rbtn));
    },
    // One column: eight rows, the rest one tap away. Beside "Start your list"
    // the card is as tall as its neighbour, so it shows as many whole rows as
    // fit: first both sides, then the close ones, then those with few games.
    // What is left over makes the rows a little taller. Never air.
    _fitSignals() {
      const body = document.getElementById('signals-body');
      if (!body || !body.querySelectorAll || !window.matchMedia) return;
      const groups = ['struggles', 'wins', 'even', 'few'].map(k => document.getElementById('signals-' + k));
      if (!groups[0] || !groups[1]) return;
      const rows = groups.map(g => g ? Array.from(g.querySelectorAll('.signal-row')) : []), n = rows.map(x => x.length);
      const wide = window.matchMedia('(min-width: 1024px)').matches;
      let show, high = 0;
      groups[0].hidden = groups[1].hidden = false;
      const lead = room => {
        const over = Math.max(0, n[0] + n[1] - room), off = Math.max(0, Math.min(over, n[0] - Math.ceil(room / 2)));
        return [n[0] - off, n[1] - (over - off), 0, 0];
      };
      const blind = !n[0] && !n[1] && n[2] + n[3] > 0;
      if (!wide) { show = blind ? [0, 0, Math.min(5, n[2]), Math.min(5, n[3])] : lead(8); groups[0].hidden = groups[1].hidden = blind; }
      else {
        const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16, rowH = 3 * rem, head = 2.25 * rem;
        const foot = body.querySelector('.signals-actions');
        const fixed = (foot ? foot.offsetHeight : 0) + (blind ? 0 : 2 * head - 0.75 * rem + (n[0] ? 0 : rowH) + (n[1] ? 0 : rowH));
        // The least it asks for, so the neighbour sets the height.
        body.style.setProperty('--sig-min', Math.ceil(fixed + (blind ? head : 0) + Math.min(6, n[0] + n[1] + n[2] + n[3]) * rowH) + 'px');
        let free = body.clientHeight - fixed;
        // Nothing to call on either side: the few games it has stand alone.
        groups[0].hidden = groups[1].hidden = blind;
        show = lead(Math.max(blind ? 0 : 2, Math.floor(free / rowH)));
        free -= (show[0] + show[1]) * rowH;
        [2, 3].forEach(i => {
          const fit = Math.min(n[i], Math.floor((free - head) / rowH));
          if (fit < 1 || (i === 3 && show[2] < n[2])) return;
          show[i] = fit; free -= head + fit * rowH;
        });
        const total = show.reduce((a, b) => a + b, 0);
        high = total ? Math.min(4 * rem, rowH + Math.max(0, free) / total) : 0;
      }
      if (high) body.style.setProperty('--sig-h', high.toFixed(2) + 'px'); else body.style.removeProperty('--sig-h');
      groups.forEach((g, i) => { if (g) { rows[i].forEach((r, k) => { r.hidden = k >= show[i]; }); if (i > 1) g.hidden = !show[i]; } });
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
      if (MetaScope.deckStory) MetaScope.deckStory.roundTabs(this);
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
      document.getElementById('round-sheet-title').textContent = 'Who you will meet \u00b7 ' + this._name();
      document.getElementById('round-summary').textContent = 'Expected ' + d.expected_wins.toFixed(1) + ' wins of ' + d.rounds +
        ' in ' + d.event.label + (d.event.id === 'avg' && d.event.players ? ' of ' + MetaScope.ui.num(d.event.players) + ' players' : '') + '.' + (d.likely_low == null ? '' : ' Most runs land ' +
          (d.likely_low === d.likely_high ? 'on ' + d.likely_low : 'between ' + d.likely_low + ' and ' + d.likely_high) + '.');
      const sel = document.getElementById('round-event-size');
      const cur = String(st.roundEvent);
      // The closed select is narrow on a phone: the first word says it. How many players is in the sentence above.
      sel.innerHTML = '<option value="avg">Average</option>' +
        (d.events || []).map(e => '<option value="' + e.id + '">' + escapeHtml(this._shortEvent(e.name)) + ' (' + e.players + ' players)</option>').join('');
      sel.value = cur;
      const row = (r) => {
        const cls = this._roundBucket(r);
        const arrow = cls === 'favorable' ? '\u25B2' : cls === 'unfavorable' ? '\u25BC' : '\u25B6';
        const rateTxt = r.mirror ? '50.0%' : arrow + ' ' + r.win_rate.toFixed(1) + '%' + (r.estimated ? ' <small class="est">est.</small>' : '');
        const tip = r.estimated ? 'Fewer than ' + d.floor_games + ' games, so this uses the deck\'s rate against the whole field.' : '';
        return MetaScope.signalRow({
          cls: cls, thin: !r.mirror && r.thin && r.games > 0, extraClass: r.mirror || !r.games ? 'signal-row--thin' : '',
          // Range marks belong to a measured rate, never to an estimate.
          rate: r.mirror || r.estimated ? null : r.win_rate, games: r.games,
          name: r.mirror ? 'Mirror' : r.display_name || r.opponent, href: '/decks/' + encodeURIComponent(r.opponent),
          rateText: rateTxt, barPct: MetaScope.barPct(r.win_rate), title: tip,
          ariaLabel: (r.mirror ? 'Mirror' : r.display_name || r.opponent) + ', ' + (r.mirror ? '50.0' : r.win_rate.toFixed(1)) + '%',
          meta: this._facesText(r.expected_faces) + (r.games ? ' \u00b7 ' + Number(r.games).toLocaleString('en-US') + ' games' : ''),
        });
      };
      const ee = d.everyone_else;
      const paint = () => { rows.innerHTML = d.rows.map(row).join('') + MetaScope.signalRow({
        cls: 'even', thin: false, extraClass: 'signal-row--thin round-else',
        name: 'Everyone else \u00b7 ' + ee.share.toFixed(1) + '% of the field',
        rateText: ee.win_rate.toFixed(1) + '%', barPct: MetaScope.barPct(ee.win_rate),
        meta: this._facesText(ee.expected_faces),
      }); };
      motion.swap(rows, paint, '.signal-row');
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
    // The narrow sheet's one select, and /decks/<deck>?open=matchups.
    _initMatchups() {
      const one = document.getElementById('matchup-sort-one');
      if (one) one.addEventListener('change', () => {
        const [key, dir] = String(one.value || '').split(':');
        if (!key) return;
        this.state.matchupSort = dir ? null : key;
        if (dir) Object.assign(this.state, { sortKey: key, sortDir: dir, sortNumeric: key !== 'opponent' });
        this.renderMatchupTable();
      });
      let url;
      try { url = new URL(window.location.href); } catch (e) { return; }
      if (url.searchParams.get('open') !== 'matchups') return;
      const open = () => {
        const see = document.getElementById('matchups-see-all');
        if (!see || !this.state.detail) return false;
        // Gone from the address first: Back closes the sheet and does not open it again.
        url.searchParams.delete('open');
        window.history.replaceState(window.history.state, '', url);
        if ((window.history.state || {}).mdLayer) return true; // already coming back to it
        this.openMatchupSheet(see);
        const search = document.getElementById('matchup-search');
        // A keyboard waits for a tap on a phone; the field is in view either way.
        if (search && !MetaScope.ui.isPhone()) search.focus();
        return true;
      };
      const body = document.getElementById('signals-body');
      if (open() || !body || !window.MutationObserver) return;
      const watch = new MutationObserver(() => { if (open()) watch.disconnect(); });
      watch.observe(body, { childList: true, subtree: true });
    },
    openMatchupSheet(opener, filter) {
      const search = document.getElementById('matchup-search');
      // Asked for one colour of the rounds bar: an old search must not hide it.
      if (filter && search) search.value = '';
      this.state.matchupFilter = filter || this.state.matchupFilter || 'signals';
      document.querySelectorAll('#matchup-chips .chip').forEach(c => c.classList.toggle('is-active', c.dataset.filter === this.state.matchupFilter));
      this.state.matchupSort = this.state.matchupSort === undefined ? 'faced' : this.state.matchupSort;
      this.renderMatchupTable();
      MetaScope.sheet.open('matchup-sheet', opener);
      // The chip that is on stands in view in the row that scrolls sideways.
      const row = document.getElementById('matchup-chips'), on = row && row.querySelector('.is-active');
      if (on) row.scrollLeft = Math.max(0, on.offsetLeft - row.offsetLeft - 8);
    },
    // Nothing matched the typed name. If it is a deck of this scope or of the
    // game at all, say it by its name.
    async _noGames(typed) {
      const ui = MetaScope.ui, variant = this._grain() === 'variant';
      const key = getDivision() + '|' + (variant ? 'variant' : 'family') + '|' + Array.from(MetaScope.state.tournamentIds || []) + '|' + MetaScope.state.last6w;
      if (!this._names || this._names.key !== key) {
        this._names = { key, list: null };
        try {
          const rows = await api('/api/decks?division=' + getDivision() + '&merge=' + (variant ? 'variant' : 'family'), { timeoutMs: 30000 });
          this._names.list = (rows || []).filter(r => !ui.isUnknown(r.archetype)).map(r => ({ name: ui.deckName(r), words: r.archetype + ' ' + (r.display_name || '') }));
        } catch (e) { this._names = null; return; }
      }
      const out = document.getElementById('matchup-none'), box = document.getElementById('matchup-search');
      const list = (this._names || {}).list;
      if (!out || !list || !box || box.value.trim() !== typed) return;
      const hit = list.find(d => ui.foldText(d.name) === ui.foldText(typed)) || list.find(d => ui.matchesWords(d.words, typed));
      if (hit) out.textContent = 'No games against ' + hit.name + ' in this scope.';
    },
    // The mirror is one row, with the numbers of the Families view: by version both
    // seats were counted, and each version of the deck had a row of its own.
    _oneMirror(rows) {
      const own = rows.filter(r => r.mirror && r.wins != null);
      if (!own.length) return rows;
      const sum = k => own.reduce((n, r) => n + (Number(r[k]) || 0), 0);
      const one = Object.assign({}, own[0], { opponent: own.length > 1 ? this.state.archetype : own[0].opponent, names: own.map(r => r.opponent).join(' '),
        games: Math.floor(sum('games') / 2), ties: Math.floor(sum('ties') / 2), wins: null, losses: null, win_rate: 50, bucket: 'even',
        opp_share: sum('opp_share'), expected_faces: sum('expected_faces') });
      return rows.filter(r => !own.includes(r)).concat(one).sort((a, b) => b.games - a.games);
    },
    renderMatchupTable() { return motion.swap('#matchup-table tbody', () => this._renderMatchupTable(), 'tr'); },
    _renderMatchupTable() {
      const tbody = document.querySelector('#matchup-table tbody');
      if (!tbody) return;
      const sg = Object.assign({ favorable: [], unfavorable: [] }, this._signals(), { all: this._oneMirror(this._namedMatchups()) });
      const filter = this.state.matchupFilter || 'signals';
      const searchEl = document.getElementById('matchup-search');
      const q = ((searchEl && searchEl.value) || '').trim();
      let rows;
      if (filter === 'signals') rows = (sg.favorable || []).slice(0, 12).concat((sg.unfavorable || []).slice(0, 6));
      else if (filter === 'wins') rows = sg.favorable || [];
      else if (filter === 'struggles') rows = sg.unfavorable || [];
      else if (filter === 'even') rows = (sg.all || []).filter(r => r.bucket === 'even' && !r.mirror);
      else if (filter === 'thin') rows = (sg.all || []).filter(r => r.games < MetaScope.ui.THIN_GAMES && !r.mirror);
      else rows = sg.all || [];
      // A typed name looks through every matchup, whichever chip is on.
      if (q) rows = (sg.all || []).filter(r => MetaScope.ui.matchesWords(r.opponent + ' ' + (r.display_name || '') + (r.mirror ? ' mirror ' + (r.names || '') : ''), q));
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
      // A rate sort ranks what has the games behind it; the rest follow, in the same order.
      const byRate = mode === 'rate' || mode === 'swing' || (!mode && this.state.sortKey === 'win_rate');
      let few = [];
      if (byRate) {
        few = rows.filter(r => !r.eligible && !r.mirror);
        rows = rows.filter(r => r.eligible || r.mirror);
      }
      // The heads and both selects show the sort that is on.
      const shownKey = mode === 'faced' ? 'rounds_of_9' : mode === 'rate' ? 'win_rate' : mode ? '' : this.state.sortKey || 'games';
      const shownDir = mode === 'faced' ? 'desc' : mode === 'rate' ? (filter === 'struggles' ? 'asc' : 'desc') : this.state.sortDir || 'desc';
      document.querySelectorAll('#matchup-table thead th[data-sort]').forEach(th => {
        const on = th.dataset.sort === shownKey;
        th.classList.toggle('sort-asc', on && shownDir === 'asc');
        th.classList.toggle('sort-desc', on && shownDir === 'desc');
        if (on) th.setAttribute('aria-sort', shownDir === 'asc' ? 'ascending' : 'descending');
        else th.removeAttribute('aria-sort');
      });
      const oneSort = document.getElementById('matchup-sort-one');
      if (oneSort) oneSort.value = mode || (shownKey === 'rounds_of_9' && shownDir === 'desc' ? 'faced' : shownKey + ':' + shownDir);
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
        note.hidden = byRate || !rows.some(r => !r.eligible);
        note.textContent = 'Grey names have fewer than ' + sg.floor_games + ' games, too few to call.';
      }
      if (!rows.length && !few.length) {
        const st = MetaScope.state, narrow = !!((st.tournamentIds && st.tournamentIds.size) || st.last6w);
        tbody.innerHTML = '<tr class="mt-empty"><td colspan="6" class="muted">' + (q
          ? '<p id="matchup-none">No games against \u201c' + escapeHtml(q) + '\u201d in this scope.</p>' +
            (narrow ? '<button type="button" class="btn btn-secondary btn-lg" data-does="commit" data-scope-reset>Look in Current Meta</button>' : '')
          : 'No matchups in this view.') + '</td></tr>';
        if (q) this._noGames(q);
        return;
      }
      const n = v => Number(v || 0).toLocaleString('en-US');
      const lift = (this.state.detail || {}).card_lift_available;
      const row = r => {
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
          '<td class="mt-name"><a class="archetype-link" href="/decks/' + encodeURIComponent(r.opponent) + '">' + escapeHtml(r.display_name || r.opponent) + '</a></td>' +
          '<td class="numeric mt-rate"><span class="mt-pct mt-pct--' + k + (few ? ' mt-pct--few' : '') + '">' + Number(r.win_rate).toFixed(1) + '%</span>' +
            '<span class="mt-bar signal-row--' + k + (r.games < MetaScope.ui.THIN_GAMES ? ' signal-row--thin' : '') + '">' + bar + '</span></td>' +
          '<td class="numeric mt-games">' + n(r.games) + '<span class="mt-unit"> ' + (r.games === 1 ? 'game' : 'games') + '</span>' +
            '</td>' +
          '<td class="mt-rec" title="Wins, losses, ties">' + n(r.wins) + '-' + n(r.losses) + '-' + n(r.ties) + '</td>' +
          '<td class="numeric mt-faces">' + this._facesText(this._faces(r)) + '</td>' +
          '<td class="mt-cards">' + (lift ? '<button type="button" class="cards-link" data-opponent="' + escapeHtml(r.opponent) + '" aria-label="Cards against ' + escapeHtml(r.opponent) + '">cards</button>' : '') + '</td></tr>';
      };
      tbody.innerHTML = rows.map(row).join('') + (few.length
        ? '<tr class="mt-few"><td colspan="6">Few games: under ' + sg.floor_games + ' games</td></tr>' + few.map(row).join('') : '');
      this._pairLinks(tbody, name => { const r = rows.concat(few).find(x => x.opponent === name); return r && r.mirror && r.wins == null ? this._mirrorPair() : null; });
      tbody.querySelectorAll('.cards-link').forEach(b =>
        b.addEventListener('click', () => this.openCardSheet(null, b, b.dataset.opponent)));
    },
    // The grey shapes the page ships with, kept to use again after a failure.
    _SKEL: ['signals-body', 'consensus-list', 'featured-body', 'version-body', 'rounds-strip'],
    _keepSkeleton() {
      this._skel = {};
      this._SKEL.forEach(id => { const e = document.getElementById(id); if (e) this._skel[id] = e.innerHTML; });
    },
    _putSkeleton() {
      Object.keys(this._skel || {}).forEach(id => { const e = document.getElementById(id); if (e && e.innerHTML !== this._skel[id]) e.innerHTML = this._skel[id]; });
      const vs = document.getElementById('version-section');
      if (vs) vs.hidden = this._isUnknown();
    },
    // Every place that shows a number of the chosen scope.
    _scoped() {
      return ['#deck-summary', '#deck-sample', '#verdict-strip', '#record-line', '.dvh-right', '#deck-version-chips', '.deck-columns']
        .concat(Array.from(document.querySelectorAll('#division-strip .div-cell-text')));
    },
    async load(retry) {
      const gen = ++this._loadGen;
      const division = getDivision();
      const loads = MetaScope.loads, signal = batch('deck');
      // Something to keep: the last numbers stay, dimmed, until the new ones land.
      const kept = retry || !!this._shown;
      if (!retry) {
        loads.forget('deck');
        // A sheet of the old scope closes with it.
        if (this._shown !== undefined && MetaScope.sheet && MetaScope.sheet._open) MetaScope.sheet.close();
        // What is on screen is whole: keep it, in case the new scope never lands.
        if (this.state.detail && this._shown) this._good = this._snapshot();
      }
      this.state.detail = null;
      this._vizDrawn = false;
      this._featuredById = {};
      this._mastersVersions = null;
      if (!kept) this._putSkeleton();
      if (!retry) this._setLoadState(kept ? 'refresh' : 'loading');
      loads.start('deck');
      const copyBaseline = document.getElementById('copy-consensus-btn');
      const downloadBaseline = document.getElementById('download-consensus-btn');
      if (copyBaseline) copyBaseline.disabled = true;
      if (downloadBaseline) { downloadBaseline.disabled = true; downloadBaseline.hidden = true; }
      const coreGalleryBtn = document.getElementById('core-gallery');
      if (coreGalleryBtn) coreGalleryBtn.disabled = true;
      const shareBuildBtn = document.getElementById('share-build-btn');
      if (shareBuildBtn) shareBuildBtn.disabled = true;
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
        const detailReq = api('/api/decks/' + arch + '?division=' + division + '&roster=0', { timeoutMs: 45000, signal });
        this._neighborsOf(arch, division, signal, current);
        this.state.viz = null;
        api('/api/decks/' + arch + '/viz?division=' + division, { timeoutMs: 45000, signal }).catch(() => null).then(v => {
          if (!current()) return;
          this.state.viz = v;
          this.renderViz();
        });
        const detail = await detailReq;
        if (!current()) return;
        this.state.detail = detail;
        if (await this._noListsYet(detail)) {
          if (current()) { loads.done('deck'); this._setLoadState('nolists'); MetaScope.ui.stale(this._scoped(), false); }
          return;
        }
        if (!current()) return;
        loads.done('deck');
        this._setLoadState('ready');
        this._okDivision = division;
        this._okEvents = this._eventsKey();
        this._paintAll();
        this._initRoster();
        const late = e => (e === '#deck-sample' && this._late('#deck-sample')) ||
          ((e === '.dvh-right' || e === '#deck-version-chips') && (!this.state.neighbors || this._nbDivision !== division));
        if (MetaScope.ui) MetaScope.ui.land(this._scoped().filter(e => !late(e)));
      } catch (e) {
        if (gen !== this._loadGen) return;
        this._setLoadState('failed');
        loads.fail('deck', e, { what: 'this deck for ' + _scopeWord(), hosts: ['#deck-error'], retry: () => this.load(true) });
        if (playerSelect) playerSelect.disabled = true;
        if (individualHost) {
          individualHost.innerHTML = '<div class="decklist-state decklist-state--error" role="alert">' +
            '<span>Could not load deck details.</span> ' +
            '<button class="btn btn-sm btn-ghost deck-detail-retry" type="button">Retry</button></div>';
          const again = individualHost.querySelector('.deck-detail-retry');
          if (again) again.addEventListener('click', () => loads.retry());
        }
      }
    },
    _late(sel) { const e = document.querySelector(sel); return !!(e && e.classList.contains('is-stale')); },
    // Everything the deck's own answer draws. load() and "Show Masters again".
    _paintAll() {
      this._paintGrain();
      this.renderHeader();
      this.renderRecord();
      this.renderHeadlines();
      this.renderSignals();
      this.renderBeats();
      this.renderConsensus();
      this.renderVersion();
      this.renderPlayerSelect();
      this.renderFeatured();
      this.renderDay2Delta();
      this._initRoster();
        this.renderNeighbors();
      this.renderRounds();
      this.renderViz();
      if (document.getElementById('matchup-sheet') && this.state.matchupFilter) this.renderMatchupTable();
      // The sample line came first: now that the deck is known, it may have more to say.
      const sample = document.getElementById('deck-sample');
      if (sample && this.state.field && this._nothingToCall()) this._paintSample();
    },

    // ---------- A scope that did not load ----------
    _eventsKey() { const st = MetaScope.state || {}; return [!!st.last6w, Array.from(st.tournamentIds || []), getDay()].join('|'); },
    // The whole view as it stands, numbers and the lines that say what they count.
    _snapshot() {
      const sample = document.getElementById('deck-sample');
      return {
        division: this._okDivision, events: this._okEvents,
        detail: this.state.detail, viz: this.state.viz, neighbors: this.state.neighbors, nbDivision: this._nbDivision, field: this.state.field,
        sample: sample ? sample.innerHTML : '',
        measured: Array.from(document.querySelectorAll('.measured-line')).map(e => ({ e, text: e.textContent, scope: e._scope })),
      };
    },
    // The load manager paints the card; the way back is added beside its button.
    _initShowAgain() {
      const host = document.getElementById('deck-error');
      if (!host || !window.MutationObserver) return;
      new window.MutationObserver(() => {
        const retry = host.querySelector('[data-retry]'), g = this._good;
        if (!retry || host.querySelector('.deck-restore') || !g || g.division === getDivision() || g.events !== this._eventsKey()) return;
        const name = g.division === 'all' ? 'all divisions' : g.division.charAt(0).toUpperCase() + g.division.slice(1);
        retry.insertAdjacentHTML('afterend', '<button type="button" class="btn btn-ghost deck-restore">Show ' + name + ' again</button>');
        host.querySelector('.deck-restore').addEventListener('click', () => this._showAgain());
      }).observe(host, { childList: true });
    },
    // The old scope and its numbers, from what the page holds. Nothing is asked.
    _showAgain() {
      const g = this._good;
      if (!g) return;
      ++this._loadGen;
      batch('deck');
      MetaScope.loads.forget('deck');
      MetaScope.loads.forget('deck-next');
      setDivision(g.division);
      Object.assign(this.state, { detail: g.detail, viz: g.viz, neighbors: g.neighbors, field: g.field });
      this._nbDivision = g.nbDivision;
      this._setLoadState('ready');
      this._paintAll();
      const sample = document.getElementById('deck-sample');
      if (sample) { sample.innerHTML = g.sample; sample.classList.toggle('is-thin', !!(g.field || {}).thin); }
      g.measured.forEach(m => { m.e.textContent = m.text; m.e._scope = m.scope; });
      MetaScope.ui.land(this._scoped());
      const cell = document.querySelector('#division-strip .division-cell.active');
      if (cell) cell.focus({ preventScroll: true });
    },
    // The way to the next deck is a helper: it comes back on its own, unseen.
    _neighborsOf(arch, division, signal, current) {
      const key = 'deck-next';
      return api('/api/decks/' + arch + '/neighbors?division=' + division, { signal }).then(n => {
        if (!current()) return;
        MetaScope.loads.done(key);
        this.state.neighbors = n;
        this._nbDivision = division;
        this.renderNeighbors();
        if (MetaScope.ui && this._late('.dvh-right')) MetaScope.ui.land(['.dvh-right', '#deck-version-chips']);
      }).catch(e => {
        if (!current()) return;
        this.state.neighbors = null;
        ['deck-position', 'deck-prev-label', 'deck-next-label'].forEach(id => { const x = document.getElementById(id); if (x) x.textContent = ''; });
        this.renderNeighbors();
        this._renderVersions();
        if (MetaScope.ui) MetaScope.ui.stale(['.dvh-right', '#deck-version-chips'], false);
        MetaScope.loads.fail(key, e, { keep: true, retry: () => this._neighborsOf(arch, division, signal, current) });
      });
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
    // loading: grey shapes. refresh: the last numbers, dimmed. failed: one card
    // from MetaScope.loads and nothing of another scope left on screen.
    _setLoadState(state) {
      const host = document.getElementById('deck-error'), ui = MetaScope.ui;
      if (!host || !ui) return;
      const strip = document.getElementById('verdict-strip'), cols = document.querySelector('.deck-columns');
      const busy = state === 'loading' || state === 'refresh', failed = state === 'failed';
      const wasDown = this._down;
      this._down = failed;
      if (!busy) this._shown = state === 'ready';
      [strip, document.getElementById('record-block')].forEach(el => { if (el) el.setAttribute('aria-busy', busy ? 'true' : 'false'); });
      const blank = this._isUnknown();
      const none = state === 'nolists';
      if (state === 'refresh') { ui.stale(this._scoped(), true); return; }
      const say = document.getElementById('deck-say');
      if (say) say.hidden = failed || none || blank; // the head then stands on all 12 columns
      if (strip) strip.hidden = failed || none || blank;
      if (cols) cols.hidden = failed || none || blank;
      const rec = document.getElementById('record-block');
      if (rec) rec.hidden = none;
      const page = document.getElementById('main');
      if (page) page.classList.toggle('is-unknown', blank);
      if (blank) this._renderUnknownNote(); // says what this is before the numbers land
      const nav = document.querySelector('.dvh-right');
      if (nav) nav.classList.toggle('is-alone', blank);
      host.hidden = !failed && !none;
      if (!(failed && wasDown)) host.innerHTML = '';
      const sub = document.getElementById('deck-summary'), sample = document.getElementById('deck-sample');
      if (none) {
        host.innerHTML = ui.unpublishedState('Matchups, card lists and versions for ' + this._name() + ' appear here once Limitless publishes them.');
        if (sub) sub.textContent = 'Lists not out yet';
        return;
      }
      if (!failed && state !== 'loading') return;
      ui.stale(this._scoped(), false);
      // Position and versions are numbers too: not those of another division.
      if (failed && this._nbDivision !== getDivision()) {
        const pos = document.getElementById('deck-position');
        if (pos) pos.textContent = '';
        this._renderVersions(true);
      }
      ['verdict-field', 'verdict-tier', 'verdict-trend', 'verdict-day2'].forEach(id => { const e = document.getElementById(id); if (e) e.textContent = '\u2014'; });
      document.querySelectorAll('#division-strip .div-cell-text').forEach(e => { e.innerHTML = failed ? '' : '<span class="skeleton div-cell-skel"></span>'; });
      const line = document.getElementById('record-line');
      if (line) { line.hidden = failed; line.textContent = '\u00a0'; }
      if (sub) { if (failed) sub.textContent = 'Numbers did not load'; else sub.innerHTML = '<span class="skeleton dvh-skel"></span>'; }
      if (sample && failed) sample.textContent = '\u00a0';
      this._setHead('matchup-signals', ''); this._setHead('build-section', ''); this._setHead('featured-lists', ''); this._setHead('version-section', '');
      if (failed) ['rounds-strip'].concat(this._SKEL).forEach(id => { const e = document.getElementById(id); if (e) e.innerHTML = ''; });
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
        return { label, count, slots, share: slots && count <= slots ? count * 100 / slots : null };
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
        if (foot && known) foot.textContent = 'Of everyone who finished in each band, the share who played this deck. Past the line: more often than its size gives. Hatched: could be chance.';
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
        prevBtn.title = n.prev ? 'Previous deck: ' + nice(n.prev, n.prev_display_name) : '';
        if (prevLabel) { prevLabel.textContent = nice(n.prev, n.prev_display_name) || 'First deck'; prevLabel.title = n.prev || ''; }
        resetThumb(prevThumb);
        if (n.prev && prevThumb) {
          loadCardImage(
            n.prev_card_hint || { card_name: n.prev },
            n.prev_card_image_url || null, { px: 160 }
          ).then(result => {
            if (loadGen !== this._loadGen) return;
            if (result.url) {
              prevThumb.hidden = false;
              prevThumb.src = result.file || result.url;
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
        nextBtn.title = n.next ? 'Next deck: ' + nice(n.next, n.next_display_name) : '';
        if (nextLabel) { nextLabel.textContent = nice(n.next, n.next_display_name) || 'Last deck'; nextLabel.title = n.next || ''; }
        resetThumb(nextThumb);
        if (n.next && nextThumb) {
          loadCardImage(
            n.next_card_hint || { card_name: n.next },
            n.next_card_image_url || null, { px: 160 }
          ).then(result => {
            if (loadGen !== this._loadGen) return;
            if (result.url) {
              nextThumb.hidden = false;
              nextThumb.src = result.file || result.url;
              nextThumb.onload = () => nextThumb.classList.add('loaded');
            } else {
              nextThumb.classList.add('img-failed');
            }
          });
        }
      }

      const pos = document.getElementById('deck-position');
      if (pos) pos.classList.toggle('is-family', !!n.is_family_rank);
      if (pos) pos.textContent = n.position && n.total ? '\u00b7 ' + (n.is_family_rank ? 'family ' : '') + n.position + ' of ' + n.total : '';
      const sub = document.getElementById('deck-summary');
      if (sub && n.position && n.total) {
        sub.querySelectorAll('.dvh-pos').forEach(e => e.remove());
        if (sub.textContent) sub.insertAdjacentHTML('beforeend', '<span class="dvh-pos"> \u00b7 ' + (n.is_family_rank ? 'part of ' + escapeHtml(n.display_name || '') + ', ' : '') + '#' + n.position + ' of ' + n.total + '</span>');
      }
      this._renderVersions();
    },

    // ---------- The versions of this deck ----------
    _initVersions() {
      const btn = document.getElementById('deck-versions-btn');
      if (btn) btn.addEventListener('click', () => this.openVersionsSheet(btn));
      // Chips and rows are links: a plain tap leaves through the motion layer.
      ['deck-version-chips', 'versions-list'].forEach(id => {
        const host = document.getElementById(id);
        if (host) host.addEventListener('click', e => {
          if (!e.target.closest) return;
          if (e.target.closest('.dvh-chip--all')) { this.openVersionsSheet(e.target.closest('.dvh-chip--all')); return; }
          if (e.target.closest('.ver-row.is-current')) { MetaScope.sheet.close(); return; }
          const a = e.target.closest('a[href]');
          if (!a || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          const href = a.getAttribute('href');
          // Out of the sheet: close it first, so one Back lands on the page itself.
          if (id === 'versions-list' && history.state && history.state.mdLayer) {
            window.addEventListener('popstate', () => MetaScope.go(href), { once: true });
            MetaScope.sheet.close();
          } else MetaScope.go(href, a);
        });
      });
    },
    openVersionsSheet(opener) { MetaScope.sheet.open('versions-sheet', opener); },
    // {family, rows, name} or null when the deck has one version or none.
    _versions() {
      const n = this.state.neighbors || {}, fam = n.family, sibs = n.siblings || [];
      if (!fam || sibs.length < 2) return null;
      const name = fam.display_name || fam.archetype;
      return { fam, name, rows: sibs.map(r => {
        const full = r.display_name || r.archetype;
        // The plain build carries the family's name, so its own page is the family's.
        const plain = r.archetype === fam.archetype;
        return Object.assign({}, r, { plain, full, short: plain ? 'Plain' : full.indexOf(name + ' ') === 0 ? full.slice(name.length + 1) : full });
      }) };
    },
    // Phone button, desktop chips and the sheet, from one answer. Numbers that
    // count another division are left as they are (dimmed) until theirs land.
    _renderVersions(drop) {
      const btn = document.getElementById('deck-versions-btn'), chips = document.getElementById('deck-version-chips'), list = document.getElementById('versions-list');
      if (!btn || !chips || !list) return;
      if (!drop && !this.state.neighbors && !this._isUnknown()) return; // its place is kept (see the template)
      if (!drop && this.state.neighbors && this._nbDivision !== undefined && this._nbDivision !== getDivision()) return;
      const v = drop || this._isUnknown() ? null : this._versions();
      btn.hidden = chips.hidden = !v;
      if (!v) { chips.innerHTML = list.innerHTML = ''; return; }
      const url = a => '/decks/' + encodeURIComponent(a);
      const share = x => Number(x) < 0.05 ? '<0.1%' : Number(x).toFixed(1) + '%';
      const here = v.rows.find(r => r.is_current), many = v.rows.length + ' versions';
      btn.classList.toggle('is-two', !!here);
      document.getElementById('deck-versions-name').textContent = here ? here.short : many;
      document.getElementById('deck-versions-sub').textContent = here ? (v.rows.indexOf(here) + 1) + ' of ' + many : '';
      btn.setAttribute('aria-label', (here ? here.full + ', ' + (v.rows.indexOf(here) + 1) + ' of ' + many : many + ' of ' + v.name) + '. Show all versions.');

      // Desktop: the whole family, the five most played, then the sheet.
      let top = v.rows.slice(0, 5);
      if (here && top.indexOf(here) < 0) top = top.slice(0, 4).concat(here);
      const chip = (label, pct, href, current, extra) => {
        const inner = escapeHtml(label) + ' <b>' + share(pct) + '</b>';
        return current ? '<span class="chip dvh-chip is-current is-active' + extra + '" aria-current="page">' + inner + '</span>'
          : '<a class="chip dvh-chip' + extra + '" href="' + href + '">' + inner + '</a>';
      };
      chips.innerHTML = chip('All', v.fam.usage_share, url(v.fam.archetype), v.fam.is_current, '') +
        top.map((r, i) => r.plain ? '<span class="badge dvh-chip dvh-chip--plain" title="The plain build. Counted in all versions. No page of its own.">' + escapeHtml(r.short) + ' <b>' + share(r.usage_share) + '</b></span>'
          : chip(r.short, r.usage_share, url(r.archetype), r.is_current, '')).join('') +
        '<button type="button" class="chip dvh-chip dvh-chip--all" aria-haspopup="dialog">All ' + v.rows.length + '</button>';
      this._fitChips();
      if (!this._chipsObs && window.ResizeObserver && chips.addEventListener) { this._chipsObs = new ResizeObserver(() => this._fitChips()); this._chipsObs.observe(chips); }

      // The sheet: one scale for the share bars, the family is the whole of it.
      document.getElementById('versions-title').textContent = 'Versions of ' + v.name;
      const whole = Number(v.fam.usage_share) || 1;
      const row = (r, label, o) => {
        const ok = MetaScope.ui.rankable(r), rate = r.field_rate;
        const inner = '<span class="ver-tick" aria-hidden="true">' + (o.current ? '\u2713' : '') + '</span>' +
          '<span class="ver-main"><span class="ver-name">' + escapeHtml(label) + '</span>' +
            '<span class="ver-share"><span class="ver-bar"><i style="width:' + Math.max(0.5, Math.min(100, r.usage_share / whole * 100)).toFixed(1) + '%"></i></span><b>' + share(r.usage_share) + '</b></span>' +
            (o.note ? '<span class="ver-why">' + o.note + '</span>' : '') + '</span>' +
          '<span class="ver-side">' + (ok && rate != null ? '<span class="ver-rate ver-rate--' + MetaScope.ui.step(rate) + '" title="Win rate against this field">' + Number(rate).toFixed(1) + '%</span>'
            : '<span class="ver-rate ver-rate--few" title="Under 30 players or 100 games">few</span>') +
            '<span class="ver-n">' + MetaScope.ui.num(r.player_count) + (r.player_count === 1 ? ' player' : ' players') + '</span></span>';
        const cls = 'ver-row' + (ok ? '' : ' is-few') + (o.current ? ' is-current' : '') + (o.cls || '');
        if (o.current) return '<button type="button" class="' + cls + '" aria-current="page">' + inner + '</button>';
        return o.href ? '<a class="' + cls + '" href="' + o.href + '">' + inner + '</a>' : '<div class="' + cls + '">' + inner + '</div>';
      };
      list.innerHTML = row(v.fam, 'All versions together', { current: v.fam.is_current, href: url(v.fam.archetype), cls: ' ver-row--all' }) +
        v.rows.map(r => r.plain ? row(r, v.name + ', plain', { note: 'Counted in all versions. No page of its own.' })
          : row(r, r.full, { current: r.is_current, href: url(r.archetype) })).join('');
    },
    // One line of versions: the least played step aside until the rest fit. The sheet has them all.
    _fitChips() {
      const host = document.getElementById('deck-version-chips');
      if (!host || !host.querySelectorAll) return;
      const list = Array.from(host.querySelectorAll('.dvh-chip:not(.dvh-chip--all):not(.is-current)')).slice(1);
      list.forEach(c => { c.hidden = false; });
      while (list.length && host.clientWidth && host.scrollWidth > host.clientWidth) list.pop().hidden = true;
    },
    renderVerdict() { return motion.swap('#verdict-strip', () => this._renderVerdict(), '.verdict-tile', 'data-explain'); },
    _renderVerdict() {
      const d = this.state.detail || {};
      const v = d.verdict;
      const s = d.summary || {};
      const set = (id, text) => { const e = document.getElementById(id); if (e) e.textContent = text; };
      if (!v || !s.player_count || this._isUnknown()) {
        ['verdict-field', 'verdict-tier', 'verdict-trend', 'verdict-day2'].forEach(id => set(id, '\u2014'));
        return;
      }
      const fw = v.deck_games === 0 ? null : v.field_weighted_win_rate != null ? v.field_weighted_win_rate : v.raw_win_rate;
      // Under the floor of a ranking (30 players, 100 games) the record stands here, not a rate.
      const games = Number(s.games) || 0, tiny = !MetaScope.ui.rankable(s);
      set('verdict-field', tiny && games ? this._recordText(s) : fw != null ? Number(fw).toFixed(1) + '%' : '\u2014');
      set('verdict-field-label', tiny ? this._playersText(s.player_count) + ', ' + MetaScope.ui.num(games) + (games === 1 ? ' game' : ' games') : v.weighted === false ? 'raw win rate' : this._thinField(v) ? 'vs the field' : 'vs the field (weighted)');
      const ft = document.querySelector('.verdict-tile[data-explain="field"]'), thin = !tiny && this._thinField(v);
      if (ft) { ft.classList.toggle('is-few', tiny); ft.classList.toggle('is-long', tiny && this._recordText(s).length > 7); }
      if (ft) {
        ft.classList.toggle('is-thin', thin);
        ft.querySelectorAll('.verdict-thin').forEach(e => e.remove());
        if (thin) ft.insertAdjacentHTML('beforeend', '<span class="ds-lab verdict-thin">thin: covers ' + Math.round(v.field_coverage) + '% of the field</span>');
      }
      // Two win rates of one deck stand on this page: one line says what is between them.
      const why = document.getElementById('verdict-why');
      if (why) { why.hidden = tiny || fw == null || v.weighted === false || s.win_rate == null; why.textContent = why.hidden ? '' : MetaScope.ui.pct(s.win_rate) + ' before weighting by what you will face.'; }
      set('verdict-tier', v.tier ? v.tier_label : 'No tier');
      const tl = document.querySelector('.verdict-tile[data-explain="tier"] .verdict-label');
      if (tl) tl.textContent = v.tier ? 'by share and results' : 'too few players';
      const tr = v.trend || {};
      const arrow = tr.direction === 'up' ? '\u25B2 ' : tr.direction === 'down' ? '\u25BC ' : '';
      set('verdict-trend', tr.recent_share != null ? ((tr.recent_events || 0) < 2 ? '' : arrow) + Number(tr.recent_share).toFixed(1) + '%' : '\u2014');
      set('verdict-trend-label', (tr.recent_events || 0) < 2 ? 'share of the field' : (tr.direction === 'flat' ? 'steady' : 'field') + ' share, last ' + tr.recent_events + ' events');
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
      if (MetaScope.ui) MetaScope.ui.setTitle(unknown ? 'Players without a list' : shown);
      const alias = document.getElementById('deck-alias');
      if (alias) { alias.hidden = shown === this.state.archetype; alias.textContent = 'Also listed as ' + this.state.archetype; }
      this._renderUnknownNote();

      // Inject / update the category badge inside the deck title h1.
      const titleEl = document.getElementById('deck-title');
      if (titleEl) {
        titleEl.textContent = unknown ? 'Players without a list' : shown;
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
        const few = !unknown && Number(s.games) > 0 && !MetaScope.ui.rankable(s), iv = few && MetaScope.ui.interval(s.win_rate, s.games);
        grid.classList.toggle('is-four', !!iv);
        grid.innerHTML = (iv ? [[MetaScope.ui.pct(s.win_rate), 'Raw win rate, likely ' + Math.round(iv.lo) + ' to ' + Math.round(iv.hi) + '%']] : []).concat([
          [s.avg_placing != null ? MetaScope.ui.place(s.avg_placing) : '\u2014', 'Avg placing'],
          [Number(s.player_count).toLocaleString('en-US'), 'Players'],
          [[s.wins, s.losses, s.ties].map(x => Number(x || 0).toLocaleString('en-US')).map((x, i) => '<span>' + x + ' ' + 'WLT'[i] + '</span>').join(' '), 'Record'],
        ]).map(([v, l]) =>
          '<div class="stat-tile">' +
            '<div class="stat-tile-val">' + v + '</div>' +
            '<div class="stat-tile-label">' + l + '</div>' +
          '</div>'
        ).join('');
      }

      // Fetch card image and populate the hero background + foreground card art.
      // Reset hero state first so re-renders on division change don't accumulate stale nodes.
      const hint = d.card_hint || null;
      const imgReset = document.getElementById('dvh-card-img');
      const leftReset = document.querySelector('.dvh-left');
      const renderToken = (this._imageRenderToken || 0) + 1;
      this._imageRenderToken = renderToken;
      if (imgReset) {
        imgReset.style.display = '';
        imgReset.classList.remove('loaded');
        imgReset.removeAttribute('src');
      }
      if (leftReset) leftReset.querySelectorAll('.art-placeholder').forEach(el => el.remove());

      loadCardImage(hint || { card_name: this.state.archetype }, d.card_image_url || null, { priority: 'high' })
      .then(result => {
        if (renderToken !== this._imageRenderToken) return;
        const url = result.url;
        const img = document.getElementById('dvh-card-img');
        const left = document.querySelector('.dvh-left');
        if (url) {
          if (img) {
            img.src = url;
            img.onload = () => { img.classList.add('loaded'); };
            img.onerror = () => {
              img.style.display = 'none';
              if (left) {
                left.querySelectorAll('.art-placeholder').forEach(el => el.remove());
                const cat = (this.state.detail && this.state.detail.card_category) || null;
                left.insertAdjacentHTML('beforeend', artPlaceholderHtml(this.state.archetype, cat));
              }
            };
          }
        } else {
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
        // Wide screens with a mouse: the card large and lifted (the art system's whole card, level 2), beside the picture under the pointer.
        // Nothing in the page moves, and nothing can be pressed on it.
        el.className = 'card-preview-popup'; el.setAttribute('aria-hidden', 'true');
        el.innerHTML = '<span class="card-pic"><img class="cpp-img" width="245" height="342" src="' + _emptyThumbSrc + '" alt="" /></span>';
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
          }
          // A press opens the card at every width. Rows that carry a role
          // already (the core and flex rows) have their own handler.
          if (row.hasAttribute('role') || row.matches('button, a')) return;
          row.setAttribute('role', 'button');
          row.tabIndex = 0;
          row.addEventListener('click', () => { this._hide(); MetaScope.cardSheet.fromRow(row); });
          row.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); row.click(); } });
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
        // A picture keeps its neighbours in view: the large card stands right beside it, on the side with room.
        if (rect.width <= 320) left = rect.right + 16 + popW <= vw - margin ? rect.right + 16 : rect.left - 16 - popW;
        left = Math.max(margin, Math.min(left, vw - popW - margin));

        // Vertical: centre popup on the hovered row, clamp to viewport.
        let top = rect.top + (rect.height / 2) - (popH / 2);
        if (top + popH > vh - margin) top = vh - popH - margin;
        top = Math.max(margin, top);

        this._popup.style.left = left + 'px';
        this._popup.style.top  = top  + 'px';
      },
    },

    // Build TCG Live import text from a normalized cards array (each entry must have .quantity).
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
      const out = Object.keys(base).filter(k => !seen[k]).map(k => base[k] + ' ' + escapeHtml(k.slice(0, k.lastIndexOf('|'))));
      host.innerHTML = (marks ? this._diffLegend(out) : '') +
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
              const say = (c.quantity || 0) + ' ' + (c.card_name || '') + (df > 0 ? ', ' + df + ' more than the core' : df < 0 ? ', ' + -df + ' fewer than the core' : '');
              return '<div class="gallery-thumb card-hoverable' + (df > 0 ? ' gallery-thumb--add' : df < 0 ? ' gallery-thumb--cut' : '') + '"' + ha +
                (c.card_type ? ' data-card-type="' + escapeHtml(c.card_type) + '"' : '') + ' aria-label="' + escapeHtml(say) + '">' +
                (df ? '<span class="diff-badge" title="' + (df > 0 ? df + ' more than the core' : -df + ' fewer than the core') + '">' + (df > 0 ? '+' + df : '\u2212' + -df) + '</span>' : '') +
                '<img class="gallery-thumb-img" width="245" height="342" alt="' + escapeHtml(c.card_name || '') + '" />' +
                '<span class="qty-badge">' + (c.quantity || 0) + '</span>' +
                '</div>';
            }).join('') + '</div></div>';
        }).join('');
      this._cardHover.attach(host);
      host.querySelectorAll('.gallery-thumb[data-card-name]').forEach(thumb => _whenNear(thumb, async () => {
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
          img.onerror = () => thumb.classList.add('is-failed');
          img.src = url;
        } else thumb.classList.add('is-failed');
      }));
    },

    // Fetch a card image URL, reusing the _cardHover cache to avoid duplicate requests.
    async _fetchThumbUrl(name, number, set) {
      return (await loadCardImage({
        card_name: name,
        card_set: set || null,
        card_number: number || null,
      }, null, { crossOrigin: 'anonymous' })).url;
    },

    // Save the current cards as a picture. No player name: the list on screen.
    async _downloadDeckGallery(cards, archetype, playerName, triggerBtn) {
      const done = (text) => { if (!triggerBtn) return; if (text) motion.say(triggerBtn, text); else if (motion.unsay) motion.unsay(triggerBtn); };
      if (triggerBtn) motion.say(triggerBtn, 'Saving', 0);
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
        done('');
        toast('Could not export the image. A card image could not load or blocked cross-origin access. Check your connection and try again.', 'error');
        return;
      }

      // The band on top: which deck, how much of it, measured on what, and when.
      const own = !playerName;
      const sum = (cards || []).reduce((n, c) => n + (c.quantity || 0), 0);
      const title = archetype === this.state.archetype ? this._name() : (archetype || 'Decklist');
      const mine = own && MetaScope.deckBuild.differs(), core = own && sum < 60 && !mine;
      const kind = core ? 'Core ' + sum + ' of 60' : sum === 60 ? '60 cards' : sum + ' of 60 cards';
      const scope = own && MetaScope.ui && MetaScope.ui.scopeText ? MetaScope.ui.scopeText() : '';
      const date = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }).replace('Sept', 'Sep');
      const base = own && !mine ? {} : this._baselineMap(), marks = Object.keys(base).length > 0, seen = {};
      const keyOf = c => c.card_name + '|' + (c.card_type || 'Other');
      if (marks) (cards || []).forEach(c => { seen[keyOf(c)] = (seen[keyOf(c)] || 0) + c.quantity; });
      const BAND = (marks ? 104 : 84) * SCALE;

      let totalH = PAD + BAND;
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

      ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0, 0, totalW, BAND);
      ctx.fillStyle = '#E5E7EB'; ctx.fillRect(0, BAND - SCALE, totalW, SCALE);
      ctx.fillStyle = '#111827'; ctx.font = '700 ' + (40 * SCALE) + 'px Inter, sans-serif';
      ctx.fillText(title, PAD, 46 * SCALE);
      ctx.font = '600 ' + (16 * SCALE) + 'px Inter, sans-serif';
      ctx.fillText([kind + (playerName ? ', ' + playerName : ''), scope, date].filter(Boolean).join(' \u00b7 '), PAD, 72 * SCALE);
      ctx.fillStyle = '#6B7280';
      const word = 'metadetective';
      ctx.fillText(word, totalW - PAD - ctx.measureText(word).width, 46 * SCALE);
      if (marks) {
        ctx.font = (14 * SCALE) + 'px Inter, sans-serif';
        ctx.fillText('+1 more than the core, \u22121 fewer', PAD, 94 * SCALE);
      }

      let y = PAD + BAND;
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
          const df = marks ? seen[keyOf(c)] - (base[keyOf(c)] || 0) : 0;
          this._paintDiffMark(ctx, df, x, cy, SCALE);
        });
        const rows = Math.ceil(sec.cards.length / COLS);
        y += rows * (TH + GAP);
      }

      const clean = s => String(s || '').replace(/[/\\?%*:|"<>]/g, '-').trim();
      // "Dragapult 60 cards, Current Meta Masters.jpg"
      const parts = scope.split('\u00b7').map(x => x.replace(/\(.*?\)/, '').trim());
      const where = parts.slice(0, 2).join(' ').trim();
      const what = core ? 'core ' + sum + ' of 60' : kind;
      const filename = clean(title) + ' ' + what + (playerName ? ' by ' + clean(playerName) : '') + (where ? ', ' + clean(where) : '') + '.jpg';
      let dataUrl;
      try {
        // On a phone the picture goes to the share sheet, where it can be kept or sent.
        if (navigator.canShare && canvas.toBlob && window.matchMedia('(pointer: coarse)').matches) {
          const blob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', 0.93));
          const file = new File([blob], filename, { type: 'image/jpeg' });
          if (navigator.canShare({ files: [file] })) {
            try { await navigator.share({ files: [file] }); done('Saved'); if (typeof toast === 'function') toast('Image saved', 'success'); return; }
            catch (e) { if (e && e.name === 'AbortError') { done(''); return; } } // else: save the file
          }
        }
        dataUrl = canvas.toDataURL('image/jpeg', 0.93);
      } catch (_) {
        done('');
        toast('Could not export the image. A card image blocked cross-origin access. Try again.', 'error');
        return;
      }
      const link = document.createElement('a');
      link.href = dataUrl; link.download = filename; link.click();
      done('Saved');
      if (typeof toast === 'function') toast('Image saved', 'success');
    },

    // More and fewer than the core differ in fill and line, never in hue, so
    // they read in greyscale. Blue and orange are kept for win and lose.
    // out: core cards that are not in the list at all, as "2 Crispin".
    _diffLegend(out) {
      return '<p class="diff-legend"><span class="diff-key diff-key--add">+1</span> more than the core, <span class="diff-key diff-key--cut">\u22121</span> fewer' +
        (out && out.length ? '. Left out: ' + out.join(', ') : '') + '</p>';
    },
    // The same marks on a saved picture: an ink badge, or a white one with an ink
    // edge. x, y: the card's corner; s: scale.
    _paintDiffMark(ctx, df, x, y, s) {
      if (!df) return;
      const text = df > 0 ? '+' + df : '\u2212' + -df;
      ctx.save();
      ctx.font = 'bold ' + (12 * s) + 'px sans-serif';
      const bw = ctx.measureText(text).width + 8 * s, bh = 18 * s, bx = x + 6 * s, by = y + 4 * s;
      ctx.fillStyle = df > 0 ? '#111827' : '#ffffff'; ctx.fillRect(bx, by, bw, bh);
      ctx.strokeStyle = df > 0 ? '#ffffff' : '#111827'; ctx.lineWidth = 1.5 * s; ctx.strokeRect(bx, by, bw, bh);
      ctx.fillStyle = df > 0 ? '#ffffff' : '#111827'; ctx.fillText(text, bx + 4 * s, by + 13 * s);
      ctx.restore();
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
          (c.card_type ? ' data-card-type="' + escapeHtml(c.card_type) + '"' : '') +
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
      const build = MetaScope.deckBuild, pct = this._flexPct(c), cp = this._copies(c), u = cp.usual;
      const most = Number(c.slot_cost) || Math.max(1, (Number(c.max_quantity) || 1) - (Number(c.baseline_quantity) || 0));
      const cost = u ? Math.max(1, u.n - cp.base) : most;
      const f = u ? u.f : pct;
      const key = build._key(c);
      const tr = ((this.state.detail || {}).card_trend || {})[key];
      const pill = tr && !(this.state.detail || {}).choices_scope ? '<span class="trend-pill ' + (tr.delta_pts > 0 || tr.delta_copies > 0 ? 'trend-pill--up' : 'trend-pill--down') + '" title="Change at recent events">' + escapeHtml(tr.arrow_text) + '</span>' : '';
      const share = v => this._shareText(v);
      const say = u ? share(f) + ' run ' + u.n : share(pct) + ' run it';
      const tip = share(pct) + (cp.base ? ' run more than the ' + cp.base + ' in the core' : ' run it') + (most > cost ? '. Some go up to +' + most : '') +
        (cp.opts.length > 1 ? '. ' + cp.opts.map(q => q.n + ': ' + share(q.f)).join(', ') : '');
      return this._buildRow(key, c, say, f, pill, tip);
    },
    _shareText(v) { return v > 0 && v < 1 ? 'under 1%' : Number(v || 0).toFixed(0) + '%'; },
    // One card you can add or take out. f: the bar; null leaves it away.
    _buildRow(key, c, say, f, pill, tip) {
      const name = c.card_name || 'Card';
      const n = MetaScope.deckBuild._n(key);
      return '<div class="bd-row pick-cell wall-card' + (n ? '' : ' is-none') + '" data-object="card:' + escapeHtml(name) + '" data-card-key="' + escapeHtml(key) + '"' + (tip ? ' title="' + escapeHtml(tip) + '"' : '') + this._hoverAttrs(c) + '>' +
        '<button type="button" class="card wall-open bd-open card-hoverable" data-does="over" aria-haspopup="dialog" aria-label="' + escapeHtml(name + ', ' + say + ', show the card') + '"' + this._hoverAttrs(c) + '></button>' +
        '<span class="qty-badge" aria-hidden="true">' + n + '</span><span class="name">' + escapeHtml(name) + '</span>' +
        '<span class="bd-share t-label t-clip"><span class="adopt">' + say + '</span></span>' + MetaScope.deckBuild._cellStepper(key) + '</div>';
    },
    // A rare card: count, name, share. The card sheet holds its stepper.
    _buildCell(c, withShare) {
      const build = MetaScope.deckBuild, key = build._key(c), n = build._n(key), base = build._n(key, build.core);
      return '<div class="bd-cell card-hoverable' + (n !== base ? ' is-diff' : '') + (n ? '' : ' is-none') + '" role="button" tabindex="0" data-bd-cell="' + escapeHtml(key) + '"' +
        ' aria-label="' + escapeHtml(n + ' ' + c.card_name + ', show the card') + '"' + this._hoverAttrs(c) + '>' +
        '<span class="qty">' + n + '</span><span class="name">' + escapeHtml(c.card_name) + '</span>' +
        (withShare ? '<span class="bd-pct">' + this._shareText(this._flexPct(c)) + '</span>' : '') + '</div>';
    },
    _coreGroup(type) {
      const t = String(type || '').toLowerCase();
      return t.startsWith('pok') ? 'Pok\u00e9mon' : t.startsWith('energy') ? 'Energy' : 'Trainer';
    },
    // "Pokémon · 16 (core 14)": what the cells under it add up to now, and the
    // core's count only when it is another.
    _groupHead(name, core) {
      const build = MetaScope.deckBuild;
      const yours = Object.keys(build.list).reduce((n, k) => n + (this._coreGroup(k.slice(k.lastIndexOf('|') + 1)) === name ? build._n(k) : 0), 0);
      return name + ' \u00b7 ' + yours + (yours === core ? '' : ' (core ' + core + ')');
    },
    _coreHead(core) {
      const build = MetaScope.deckBuild;
      return build.differs() ? 'Your list \u00b7 ' + build.total() + ' cards (core ' + core + ')' : 'The core \u00b7 ' + core + ' cards';
    },
    paintCoreHeads() {
      const host = document.getElementById('consensus-list');
      if (!host || !host.querySelectorAll) return;
      host.querySelectorAll('[data-bd-group]').forEach(e => { e.textContent = this._groupHead(e.dataset.bdGroup, Number(e.dataset.bdCore)); });
      const head = host.querySelector('[data-bd-total]');
      if (head) head.textContent = this._coreHead(Number(head.dataset.bdTotal));
      this._setHead('build-section', this._buildTitle());
    },
    // Cards of yours that are not in the core: they stand as tiles too, so the
    // tiles are always the cards that get copied.
    _addedCards() {
      const build = MetaScope.deckBuild;
      return Object.keys(build.list).filter(k => !build.core[k] && build._n(k)).map(k => {
        const name = build._nameOf(k);
        return { card_name: name, card_type: k.slice(name.length + 1), quantity: 0, set_code: build.list[k].set, card_number: build.list[k].number, added: true };
      });
    },
    // A tile more or less, the others stay the elements they are.
    paintTiles() {
      const host = document.getElementById('consensus-list'), grid = host && host.querySelector && host.querySelector('.core-grid');
      if (!grid) return;
      const build = MetaScope.deckBuild, added = this._addedCards(), keys = new Set(added.map(c => build._key(c)));
      const old = Array.from(grid.querySelectorAll('[data-bd-added]')), have = new Set(old.map(t => t.dataset.bdCell));
      const fresh = added.filter(c => !have.has(build._key(c))), gone = old.filter(t => !keys.has(t.dataset.bdCell));
      if (!fresh.length && !gone.length) return;
      const headOf = c => grid.querySelector('[data-bd-group="' + this._coreGroup(c.card_type) + '"]');
      if (fresh.some(c => !headOf(c)) || gone.some(t => t.previousElementSibling.matches('[data-bd-core="0"]'))) {
        grid.outerHTML = this._coreGrid(this._baselineCards());
      } else {
        gone.forEach(t => t.remove());
        fresh.forEach(c => {
          let at = headOf(c);
          while (at.nextElementSibling && at.nextElementSibling.matches('.core-row')) at = at.nextElementSibling;
          at.insertAdjacentHTML('afterend', this._coreTile(c));
          motion.land(at.nextElementSibling);
        });
      }
      this._cardHover.attach(host);
    },
    _coreTile(c) {
      const build = MetaScope.deckBuild, key = build._key(c), n = build._n(key);
      // The cell is a box (data-object card). The picture is its raised face: one press opens the card. The count stands inside the picture.
      // The stepper stands under the picture, inside the cell, never on the badge (shown in ?view=edit).
      return '<div class="core-row wall-card' + (n !== c.quantity ? ' is-diff' : '') + (n ? '' : ' is-none') + '" data-object="card:' + escapeHtml(c.card_name) + '" data-bd-cell="' + escapeHtml(key) + '"' + (c.added ? ' data-bd-added' : '') + this._hoverAttrs(c) + '>' +
        '<button type="button" class="card wall-open card-hoverable" data-does="over" aria-haspopup="dialog" aria-label="' + n + ' ' + escapeHtml(c.card_name) + (n !== c.quantity ? ', the core has ' + c.quantity : '') + ', show the card"' + this._hoverAttrs(c) + '></button>' +
        '<span class="qty" hidden>' + n + '</span><span class="qty-badge" aria-hidden="true">' + n + '</span><span class="name">' + escapeHtml(c.card_name) + '</span>' + build._cellStepper(key) + '</div>';
    },
    // Two sums that add up to 60: what the lists agree on, and what is left to you.
    _buildTitle() {
      const d = this.state.detail || {}, s = d.consensus_summary || {}, build = MetaScope.deckBuild;
      const lists = Number(s.total_lists) || 0, n = Number(s.baseline_card_count) || 0;
      if (!lists || !n) return this._fewLists();
      if (build._detail === d && build.total() === 60) return 'Your 60 is ready';
      if (this._isEdit() && build._detail === d) { const t = build.total(), k = Math.abs(60 - t); return t < 60 ? k + (k === 1 ? ' card to go' : ' cards to go') : k + (k === 1 ? ' card too many' : ' cards too many'); }
      // Once the list is yours the card counts what is left of it, as the bar under it does.
      const left = 60 - build.total(), own = build._detail === d && left > 0 && build.differs();
      if (own) return (lists < 30 ? 'Few lists yet: ' : lists.toLocaleString('en-US') + ' lists agree on ' + n + ' cards. ') + left + (left === 1 ? ' card' : ' cards') + ' to go.';
      if (lists < 30) return this._fewLists();
      return lists.toLocaleString('en-US') + ' lists agree on ' + n + ' cards.' + (n < 60 ? ' ' + (60 - n) + (n === 59 ? ' is' : ' are') + ' yours.' : '');
    },
    _coreGrid(list) {
      const group = c => this._coreGroup(c.card_type);
      const order = ['Pok\u00e9mon', 'Trainer', 'Energy'];
      const groups = {};
      list.concat(this._addedCards()).forEach(c => { (groups[group(c)] = groups[group(c)] || []).push(c); });
      return '<div class="core-grid wall">' + order.filter(g => groups[g]).map(g => {
        const rows = groups[g].slice().sort((a, b) => (b.quantity - a.quantity) || String(a.card_name).localeCompare(String(b.card_name))); // yours have no core count: they come last
        const total = rows.reduce((sum, c) => sum + c.quantity, 0);
        return '<div class="core-type-head wall-h" data-bd-group="' + g + '" data-bd-core="' + total + '">' + this._groupHead(g, total) + '</div>' + rows.map(c => this._coreTile(c)).join('');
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
      const rows = d.version_choices.slice(0, 3), half = this._vHalf(rows);
      motion.swap(body, () => {
        body.innerHTML = this._versionNote(this._wideNote(d)) + '<div class="version-grid">' + rows.map((v, i) => this._versionRow(v, i, half)).join('') + '</div>';
        body.querySelectorAll('.version-row').forEach(b =>
          b.addEventListener('click', () => this.openVersion(Number(b.dataset.version), b)));
      }, '.version-row', 'data-key');
    },
    // On a version page the choices come from every list of the family.
    _wideNote(d) {
      const wide = d && d.choices_scope, n = wide && ((d.version_choices || [])[0] || {}).total_lists;
      return wide ? 'From ' + (n ? Number(n).toLocaleString('en-US') + ' lists' : 'lists') + ' of every ' + escapeHtml(wide.display_name) + ' version, not only this one. ' : '';
    },
    // Half the track in points: 40 to 60, wider for all rows when a rate is out.
    _vHalf(rows) {
      const far = Math.max(0, ...rows.reduce((a, v) => a.concat(Math.abs(v.with_wr - 50), Math.abs(v.without_wr - 50)), []));
      return Math.max(10, Math.ceil(far / 5) * 5);
    },
    // "Runs Judge (75%)": a long name is cut, the share is not.
    _vName(label) {
      const m = String(label).match(/^(.*?)(\s\(\d+%\))$/);
      return '<span class="version-name' + (String(label).length > 30 ? ' is-long' : '') + '" title="' + escapeHtml(label) + '"><span class="version-card">' + escapeHtml(m ? m[1] : label) + '</span>' +
        (m ? '<span class="version-share">' + escapeHtml(m[2]) + '</span>' : '') + '</span>';
    },
    _versionNote(extra) {
      return '<p class="version-note">' + (extra || '') + '<i class="vkey vkey--with"></i>lists with it, <i class="vkey vkey--without"></i>lists without it<span class="vnote-unit"> (players)</span>. <span class="vnote-line">Line at 50%.</span></p>';
    },
    // One track per choice with a tick at 50: a full dot for lists with the
    // card, a hollow one for lists without. The better dot turns blue only
    // when the chip says the gap is more than chance.
    // i = null draws the same row without the tap (no lists to open).
    _versionRow(v, i, half) {
      const n = x => Number(x || 0).toLocaleString('en-US');
      const even = !v.clear;
      const gap = Math.abs(Number(v.with_wr) - Number(v.without_wr)).toFixed(1);
      const chip = even ? '<span class="vchip" title="No clear difference yet: the gap is within what chance gives">not clear yet</span>'
        : '<span class="vchip vchip--gap">+' + gap + ' pts ' + (v.delta_wr > 0 ? 'with' : 'without') + '</span>';
      const best = even ? '' : v.delta_wr > 0 ? 'with' : 'without';
      const at = wr => Math.max(0, Math.min(100, (Number(wr) - (50 - half)) / (2 * half) * 100));
      const end = (word, wr, players, d2) => '<span class="vend vend--' + word + (best === word ? ' is-best' : '') + '">' +
        '<span class="vend-top"><i class="vkey vkey--' + word + '"></i><span class="sr-only">' + word + ' it: </span><b>' + Number(wr).toFixed(1) + '%</b> ' +
        '<span class="vline-n">' + n(players) + '<span class="vline-unit"> players</span></span></span>' +
        (d2 != null ? '<span class="vline-d2">' + Number(d2).toFixed(1) + '% make Day 2</span>' : '') + '</span>';
      const dot = (word, wr) => '<i class="vdot vdot--' + word + (best === word ? ' is-best' : '') + '" style="left:' + at(wr).toFixed(1) + '%"></i>';
      const a = at(v.with_wr), b = at(v.without_wr);
      const tag = i == null ? 'div' : 'button';
      return '<' + tag + (i == null ? '' : ' type="button" data-version="' + i + '"') + ' class="version-row" data-key="' + escapeHtml(v.card_key || v.with_label) + '">' +
        '<span class="version-main"><span class="version-line">' + this._vName(v.with_label) + chip + '</span>' +
        '<span class="vline">' + end('with', v.with_wr, v.with_players, v.with_d2) +
        '<span class="vtrack" aria-hidden="true"><i class="vjoin" style="left:' + Math.min(a, b).toFixed(1) + '%;width:' + Math.abs(a - b).toFixed(1) + '%"></i>' +
        dot('without', v.without_wr) + dot('with', v.with_wr) + '</span>' +
        end('without', v.without_wr, v.without_players, v.without_d2) + '</span></span>' +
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
        const m = await api('/api/decks/' + encodeURIComponent(this.state.archetype) + '?division=masters&roster=0', { timeoutMs: 45000 });
        if (gen !== this._loadGen) return;
        const rows = (m && m.choices_computed && m.version_choices) || [];
        btn.hidden = true;
        const half = this._vHalf(rows.slice(0, 3));
        host.innerHTML = rows.length
          ? '<h3 class="version-from">' + this._divChip('masters') + ' versions</h3>' + this._versionNote(this._wideNote(m)) + '<div class="version-grid">' + rows.slice(0, 3).map(v => this._versionRow(v, null, half)).join('') + '</div>'
          : '<p class="signal-empty">No Masters versions for this scope. Current Meta has the most lists.</p>';
      } catch (e) {
        if (gen !== this._loadGen) return;
        btn.disabled = false;
        MetaScope.ui.errorState(host, 'Masters versions', () => this.showMastersVersions(btn));
      }
    },
    // The sheet opens in the same frame; the lists follow.
    openVersion(i, opener) {
      const v = ((this.state.detail || {}).version_choices || [])[i];
      if (!v) return;
      this.openPlayerSheet(opener, null, '', { card: v.card_key, kind: v.split_kind, name: v.card_name });
    },
    async _loadSplit(split) {
      const gen = this._loadGen;
      const host = document.getElementById('picker-list');
      try {
        const r = await api('/api/decks/' + encodeURIComponent(this.state.archetype) + '/version-players?card=' +
          encodeURIComponent(split.card) + '&kind=' + split.kind + '&division=' + encodeURIComponent(getDivision()));
        if (gen !== this._loadGen || this.state.split !== split) return;
        split.ids = new Set((r.player_ids || []).map(String));
        motion.swap(host, () => this.renderPickerList(), '.picker-row', 'data-player-id');
      } catch (e) {
        if (gen !== this._loadGen || this.state.split !== split) return;
        MetaScope.ui.errorState(host, 'those lists', () => { host.innerHTML = this._pickerWait(); this._loadSplit(split); });
      }
    },
    _pickerWait() { return '<li class="picker-wait">' + MetaScope.ui.skeleton(8, 52) + '</li>'; },
    _splitTitle(split) {
      const two = split.kind === 'B' ? '2+ ' : '';
      return split.side === 'without'
        ? 'Day 2 lists that do not run ' + two + split.name
        : 'Day 2 lists that run ' + two + split.name;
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
      return out;
    },
    // Your count, then the copies bar at full size with its key.
    _cardBuild(card) {
      const { any, flex } = this._card(card.name);
      const own = (this._individualCards || []).find(c => c.card_name === card.name);
      const type = card.type || (any && any.card_type) || (own && own.card_type);
      let html = '';
      if (type && MetaScope.deckBuild && MetaScope.deckBuild.stepper) {
        html += '<div class="cs-step"><span class="cs-step-label">In your list</span><span class="cs-step-ctl">' + MetaScope.deckBuild.stepper(card.name + '|' + type) + '</span></div>';
      }
      const cp = flex ? this._copies(flex) : null;
      if (!cp || !cp.opts.length) return html;
      const u = cp.usual, pct = v => v > 0 && v < 1 ? 'under 1%' : Math.round(v) + '%';
      const word = q => q.n + (q.n === 1 ? ' copy' : ' copies');
      const none = Math.max(0, 100 - cp.opts.reduce((t, q) => t + q.f, 0));
      const seg = (cls, f) => f >= 0.5 ? '<i class="' + cls + '" style="width:' + f.toFixed(1) + '%"></i>' : '';
      const others = cp.opts.filter(q => q !== u && q.f >= 0.5);
      return html + '<div class="cs-copies"><h3>How many lists run</h3><div class="cs-bar" aria-hidden="true">' +
        seg('is-usual', u.f) + others.map(q => seg('', q.f)).join('') + seg('is-none', none) + '</div><ul class="cs-key">' +
        '<li><i class="is-usual"></i><span>' + word(u) + ', the count shown</span><b>' + pct(u.f) + '</b></li>' +
        others.map(q => '<li><i></i><span>' + word(q) + ', another count</span><b>' + pct(q.f) + '</b></li>').join('') +
        (none >= 0.5 ? '<li><i class="is-none"></i><span>Not run</span><b>' + pct(none) + '</b></li>' : '') + '</ul></div>';
    },
    _liftUrl(what, grain) {
      return '/api/decks/' + encodeURIComponent(this.state.archetype) + '/card-lift?' + what +
        (grain === 'family' ? '&merge=family' : '') + '&division=' + encodeURIComponent(getDivision());
    },
    async openCardSheet(key, opener, opponent, grain) {
      const d = this.state.detail || {};
      const name = key ? key.split('|')[0] : '';
      // A core cell knows the name only: add the type, so the card is found.
      if (key && key.slice(-1) === '|') key += ((this._card(name).any || {}).card_type || '');
      grain = grain || this._grain();
      let r = null;
      // Core cards sit in nearly every list, so there is no "without" to compare.
      if (d.card_lift_available && (!key || this._card(name).flex)) {
        if (opener) opener.setAttribute('aria-busy', 'true');
        try {
          r = await api(this._liftUrl(key ? 'card=' + encodeURIComponent(key) : 'opponent=' + encodeURIComponent(opponent), grain));
        } catch (e) { toast('Could not load card effects', 'error'); if (!key) return; }
        finally { if (opener) opener.removeAttribute('aria-busy'); }
      }
      // Two samples: call it chance when the gap is inside 1.96 standard errors.
      const chance = x => {
        // The server shows a row only when it beats chance.
        if (x.clear || x.rate_with == null || x.rate_without == null || !x.games_with || !x.games_without) return false;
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
        // A matchup row opens the matchup sheet, as everywhere; the deck is a
        // small link beside it.
        const line = x => '<div class="cs-mrow">' + rowHtml(x, false) + (own(x) ? '' : '<a class="cs-open" href="/decks/' + encodeURIComponent(x.opponent) + '">Open deck</a>') + '</div>';
        const html = !flex || !d.card_lift_available ? ''
          : !some ? '<p class="signal-empty">No matchup effect seen yet.</p>'
          : wideNote + '<h3 class="signal-group-label">Answers</h3>' +
            ((r.answers || []).length ? r.answers.map(line).join('') : '<p class="signal-empty">No clear answers yet.</p>') +
            '<h3 class="signal-group-label">Hurts against</h3>' +
            ((r.hurts || []).length ? r.hurts.map(line).join('') : '<p class="signal-empty">Nothing it clearly hurts against.</p>') +
            '<p class="muted card-sheet-foot">No clear effect against ' + (r.no_effect_count || 0) + ' other decks</p>';
        MetaScope.cardSheet.open({
          title: name + ' in ' + this._name(), sub, facts: this._cardFacts(name), html,
          card: { name, set: card.set_code, number: card.card_number, type: card.card_type },
          onBody: e => {
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            const a = e.target.closest('a.signal-row');
            if (!a) return;
            e.preventDefault();
            const opp = decodeURIComponent(a.getAttribute('href').replace(/^\/decks\//, ''));
            this.openPair(opp, a, own({ opponent: opp }) ? this._mirrorPair() : null, grain);
          },
        }, opener);
        return;
      }
      const mirror = own({ opponent }), row = (this._signals(grain).all || []).find(x => x.opponent === opponent);
      const shown = (row && row.display_name) || opponent;
      const rows = (r && r.rows) || [];
      MetaScope.cardSheet.open({
        title: 'Cards against ' + (mirror ? 'the mirror' : shown),
        subHtml: 'Flex cards ranked by effect on this matchup, beyond what they do in every matchup' + (d.choices_scope ? ', across all ' + escapeHtml(d.choices_scope.display_name) + ' decks' : '') + '.' + (mirror ? '' : ' <a href="/decks/' + encodeURIComponent(opponent) + '">Open ' + escapeHtml(shown) + '</a>'),
        html: rows.length ? rows.map(x => rowHtml(x, true)).join('') : '<p class="signal-empty">' + escapeHtml((r && r.message) || 'No single card clearly changes this matchup.') + '</p>',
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
    renderConsensus() { return motion.swap('#consensus-list', () => this._renderConsensus(), '.flex-row', 'data-card-key'); },
    // A list goes to the clipboard exactly as _toPtcgLiveText wrote it. The button says Copied for two seconds, the toast says how many cards;
    // where the clipboard is closed the text stands selected in the copy sheet.
    async _copyOut(text, n, btn) {
      try { await navigator.clipboard.writeText(text); }
      catch (_) { if (typeof toast === 'function') toast('Could not copy. Copy it from here.', 'error'); if (MetaScope.copySheet) MetaScope.copySheet.open(text, btn); return false; }
      if (btn) { const was = btn.textContent; btn.textContent = 'Copied'; setTimeout(() => { if (btn.isConnected && btn.textContent === 'Copied') btn.textContent = was; }, 2000); }
      if (typeof toast === 'function') toast(n >= 60 ? 'Copied ' + n + ' cards' : 'Copied ' + n + ' of 60 cards', 'success');
      return true;
    },
    // ?view=edit: the list editor as a view with its own address (study/feature-map.md, N-21). Back returns to the deck page.
    _isEdit() { return /(?:^|[?&])view=edit(?:&|$)/.test((window.location && window.location.search) || ''); },
    _editUrl() { const l = window.location, q = new URLSearchParams(l.search); q.set('view', 'edit'); return l.pathname + '?' + q.toString(); },
    // Whole cards for the cells art-cards.js does not fill (it fills the wall of the list itself).
    _wallArt(root) {
      const art = MetaScope.art; if (!art || !art.card || !root || !root.querySelectorAll) return;
      root.querySelectorAll('.wall--pick > .wall-card[data-card-name]').forEach(el => {
        if (el.querySelector(':scope > .art-card') || !el.getClientRects().length) return;
        el.insertBefore(art.card({ hint: { card_name: el.dataset.cardName, card_set: el.dataset.cardSet || null, card_number: el.dataset.cardNumber || null }, name: el.dataset.cardName, w: 0 }), el.firstChild);
      });
    },
    _renderConsensus() {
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
      if (copyBtn) { if (motion.unsay) motion.unsay(copyBtn); copyBtn.disabled = !list.length; copyBtn.textContent = 'Copy list'; }
      // An action tile keeps its icon: only its label is written.
      const lab = (b, t) => { const l = b.querySelector('.act-tile-label'); if (l) l.textContent = t; else b.textContent = t; };
      if (downBtn) { if (motion.unsay) motion.unsay(downBtn); downBtn.disabled = !list.length; lab(downBtn, 'Save image'); downBtn.hidden = !list.length; }
      if (galleryBtn) { galleryBtn.disabled = !list.length; lab(galleryBtn, galleryBtn.querySelector('.act-tile-label') ? 'Cards' : 'Card view'); }
      const shareBtn = document.getElementById('share-build-btn');
      if (shareBtn) { if (motion.unsay) motion.unsay(shareBtn); shareBtn.disabled = !list.length; }
      if (!list.length) {
        if (MetaScope.deckBuild._link != null) setTimeout(() => MetaScope.deckBuild._openLink(), 0);
        host.innerHTML = completeLists > 0
          ? '<div class="decklist-state">No cards meet ' + threshold + '% agreement across ' + completeLists +
            ' complete lists.</div>'
          : '<div class="decklist-state">' + (this._isUnknown() ? 'These players have no published list, so there is nothing to copy yet.' : 'No complete decklists are available for a shared baseline yet.') + '</div>';
        return;
      }
      const build = MetaScope.deckBuild;
      build.sync();
      build.paintActions();
      this._setHead('build-section', this._buildTitle());
      const totalPlayers = Number(core.total_players) || 0;
      const coverage = core.coverage_pct != null ? Math.round(Number(core.coverage_pct)) : null;
      const from = '<span class="core-coverage">' + (completeLists > 0 && completeLists < 30
        ? 'only ' + completeLists + (completeLists === 1 ? ' list' : ' lists')
        : completeLists.toLocaleString('en-US') + ' lists' +
          (coverage != null && coverage < 95 && totalPlayers ? ', ' + coverage + '% of players' : '')) + '</span>';
      let html = '';
      if (overflow > 0) {
        html += '<p class="decklist-state decklist-state--warning" role="status">Shared baseline: ' + baselineCount +
          ' cards; ' + slotsRemaining + ' slots remain; sample: ' + completeLists +
          ' complete lists. Shared choices exceed 60 by ' + overflow +
          '. Take ' + overflow + ' out before you play.</p>';
      }
      // In the editor the counter, the line of what was done and Reset stand in the list's own column (#p7-bar-host, #p7-reset-host); on the deck page inside the list.
      const barHost = document.getElementById('p7-bar-host'), resetHost = document.getElementById('p7-reset-host');
      html += '<h3 class="signal-group-label core-head"><span data-bd-total="' + baselineCount + '">' + this._coreHead(baselineCount) + '</span>' + from + '</h3>' + (barHost ? '' : build.status()) + this._coreGrid(list);
      // Seven rows, more where the matchups beside them stand taller (_fitFlex).
      // After Fill, the cards you now hold follow them out of the fold.
      const FLEX_SHOWN = this._flexRows || 7;
      const held = c => build._n(build._key(c)) !== build._n(build._key(c), build.core);
      const shown = (c, i) => i < FLEX_SHOWN || (build.promote && held(c));
      const top = flex.filter(shown);
      const rest = flex.filter((c, i) => !shown(c, i));
      const yours = rest.filter(held).length;
      const common = rest.filter(c => this._flexPct(c) >= 5), rare = rest.filter(c => this._flexPct(c) < 5);
      const small = rare.filter(c => this._flexPct(c) >= 1), tiny = rare.filter(c => this._flexPct(c) < 1);
      const steps = [
        common.length && {
          id: 'flex-rest', html: () => common.map(c => this._flexRow(c)).join(''),
          label: 'Show ' + common.length + (yours ? ' more, ' + yours + ' in your list' : ' more cards'),
        },
        rare.length && {
          id: 'flex-rare',
          html: () => small.concat(tiny).map(c => this._flexRow(c)).join(''),
          label: common.length ? 'Show ' + rare.length + ' rare cards, under 5% of lists' : 'Show ' + rare.length + ' more cards, all under 5%',
        },
      ].filter(Boolean);
      // Cards of yours that no core or flex row shows.
      const listed = new Set(flex.map(c => build._key(c)));
      const others = Object.keys(build.list).filter(k => !listed.has(k) && !build.core[k] && build.list[k].n);
      // A repaint of the same numbers keeps what was folded open.
      if (!this._buildKeep) this._flexOpen = 0;
      let open = Math.min(this._flexOpen || 0, steps.length);
      // The cards you choose: on the deck page behind one row that opens in place; in ?view=edit they stand open, each with its stepper.
      const editing = this._isEdit(), slotsOpen = editing || !!this._slotsOpen, left = Math.max(0, 60 - baselineCount);
      if (flex.length || others.length) {
        const slotsSay = left === 1 ? '1 card is yours to choose' : left + ' cards are yours to choose';
        html += '<section class="p7-slots" id="p7-slots" data-object="group:slots" aria-label="' + slotsSay + '">' +
          (editing ? '<h3 class="t-heading p7-slots-h" id="open-slots">' + slotsSay + '</h3>'
            : '<div class="item-group rows"><button type="button" class="item row-m p7-slots-row" id="p7-slots-row" data-does="fold" aria-expanded="' + slotsOpen + '" aria-controls="p7-slots-body">' +
              '<span class="item-content"><span class="item-title">Choose your ' + left + (left === 1 ? ' card' : ' cards') + '</span><span class="item-desc">' + flex.length + ' cards that some lists run</span></span>' +
              '<span class="item-actions"><i class="row-chev" aria-hidden="true"></i></span></button></div>') +
          '<div class="p7-slots-body" id="p7-slots-body"' + (slotsOpen ? '' : ' hidden') + '>';
        html += '<div class="wall wall--pick" id="flex-top">' + top.map(c => this._flexRow(c)).join('') +
          others.map(k => {
            const e = build.list[k], name = build._nameOf(k);
            return this._buildRow(k, { card_name: name, set_code: e.set, card_number: e.number }, 'Your own pick', null);
          }).join('') + '</div>';
        if (steps.length) {
          html += steps.map((s, i) => '<div class="wall wall--pick" id="' + s.id + '"' + (i < open ? '' : ' hidden') + '>' + s.html() + '</div>').join('') +
            '<button class="btn btn-secondary btn-xl btn-block" id="flex-more" type="button" data-does="more" aria-expanded="' + (open ? 'true' : 'false') + '">' +
            (open < steps.length ? steps[open].label : 'Show fewer') + '</button>';
        }
        html += '</div></section>';
      }
      if (barHost) { barHost.innerHTML = build.status() + build.bar(); if (resetHost) resetHost.innerHTML = build.resetHtml(); }
      else html += build.bar() + build.resetHtml();
      host.innerHTML = html;
      this._wallArt(host);
      const activate = t => {
        if (!t.closest('.wall-open, .bd-cell')) return false;
        const row = t.closest('.bd-row[data-card-key]'), cell = t.closest('.core-row, .bd-cell');
        if (row) this.openCardSheet(row.dataset.cardKey, row.querySelector('.bd-open'));
        else if (cell) this.openCardSheet(cell.classList.contains('core-row') && !cell.matches('[data-bd-added]') ? cell.dataset.cardName + '|' : cell.dataset.bdCell, cell.querySelector('.wall-open') || cell);
        return !!(row || cell);
      };
      host.onclick = e => { activate(e.target); };
      host.onkeydown = e => { if ((e.key === 'Enter' || e.key === ' ') && e.target.getAttribute('role') === 'button' && activate(e.target)) e.preventDefault(); };
      const slotsRow = document.getElementById('p7-slots-row'), slotsBody = document.getElementById('p7-slots-body');
      if (slotsRow && slotsBody) slotsRow.addEventListener('click', () => {
        const on = slotsBody.hidden; this._slotsOpen = on;
        motion.fold(slotsBody, on); slotsRow.setAttribute('aria-expanded', String(on));
        if (on) { this._wallArt(slotsBody); this._cardHover.attach(slotsBody); }
      });
      const more = document.getElementById('flex-more');
      if (more) more.addEventListener('click', () => {
        if (open < steps.length) {
          const box = document.getElementById(steps[open].id);
          if (box) { motion.fold(box, true); this._wallArt(box); this._cardHover.attach(box); }
          open += 1;
        } else {
          steps.forEach(s => { const box = document.getElementById(s.id); motion.fold(box, false); });
          open = 0;
          const head = document.getElementById('p7-slots');
          if (head && head.getBoundingClientRect().top < 0) head.scrollIntoView({ block: 'center', behavior: motion.still && motion.still() ? 'auto' : 'smooth' });
        }
        this._flexOpen = open; if (!open) this._fitFlex();
        more.textContent = open < steps.length ? steps[open].label : 'Show fewer';
        more.setAttribute('aria-expanded', open ? 'true' : 'false');
      });
      this._cardHover.attach(host);
      this._fitFlex();
    },
    // Desktop: this card and the matchups beside it end together. The list shows as many
    // flex rows as the taller neighbour leaves room for; the last pixels go into the rows.
    _fitFlex() {
      const card = document.getElementById('build-section'), beside = document.getElementById('matchup-signals');
      if (!card || !beside || !window.ResizeObserver || !window.requestAnimationFrame) return;
      if (!this._flexRo) { this._flexRo = new ResizeObserver(() => this._fitFlex()); this._flexRo.observe(beside); }
      if (this._flexWait) return;
      this._flexWait = requestAnimationFrame(() => {
        this._flexWait = 0;
        const top = document.getElementById('flex-top'), row = top && top.querySelector('.bd-row');
        if (!row || this._flexOpen) return;
        const now = this._flexRows || 7, h = parseFloat(getComputedStyle(row).minHeight) || 40;
        let want = 7;
        if (window.matchMedia('(min-width: 1024px)').matches && card.offsetTop === beside.offsetTop) {
          // The neighbour's own height: the row's height unless this card made it.
          const last = Array.from(beside.children).filter(x => x.offsetHeight).pop();
          const need = last ? last.getBoundingClientRect().bottom - beside.getBoundingClientRect().top + parseFloat(getComputedStyle(beside).paddingBottom) : 0;
          const mine = card.offsetHeight - top.offsetHeight + top.children.length * h;
          want = Math.max(7, Math.min(20, now + Math.floor((need - mine) / h)));
        }
        if (want === now) return;
        const keep = this._buildKeep;
        this._flexRows = want; this._buildKeep = true;
        try { this.renderConsensus(); } finally { this._buildKeep = keep; }
      });
    },
    _divChip(division) {
      const d = String(division || '').toLowerCase();
      return '<span class="div-chip div-chip--' + escapeHtml(d) + '">' + escapeHtml(d ? d.charAt(0).toUpperCase() + d.slice(1) : '') + '</span>';
    },
    renderFeatured() {
      const d = this.state.detail || {};
      const body = document.getElementById('featured-body');
      this._paintBrowse();
      if (!body) return;
      // Your division first: a Juniors page opens with Juniors lists.
      const mine = getDivision();
      const feats = (d.featured_lists || []).slice();
      if (mine === 'seniors' || mine === 'juniors') feats.sort((a, b) => (b.division === mine) - (a.division === mine));
      this._featuredById = {};
      feats.forEach(f => { this._featuredById[String(f.player_id)] = f; });
      const views = document.getElementById('lists-view');
      if (views) views.hidden = feats.length < 2;
      if (feats.length > 1 && this._listsView() === 'side') { this._renderSide(body, feats); return; }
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
    // ---------- The eight lists side by side ----------
    _listsView() {
      if (this._listsMode == null) {
        try { this._listsMode = sessionStorage.getItem('mdLists') === 'side' ? 'side' : 'tiles'; } catch (e) { this._listsMode = 'tiles'; }
      }
      return this._listsMode;
    },
    _initLists() {
      const box = document.getElementById('lists-view');
      if (!box || !box.querySelectorAll) return;
      const paint = () => box.querySelectorAll('.seg-btn').forEach(b => b.setAttribute('aria-pressed', b.dataset.mode === this._listsView() ? 'true' : 'false'));
      initSegToggle(box, this._listsView(), mode => {
        this._listsMode = mode;
        try { sessionStorage.setItem('mdLists', mode); } catch (e) { /* this visit only */ }
        paint();
        if (this.state.detail) motion.size(document.getElementById('featured-body'), () => this.renderFeatured());
      });
      paint();
    },
    // One row per card that is not the same everywhere, the ones that differ most
    // first: the distance is the sum, over the lists, of copies above or below the core.
    _sideRows(feats) {
      const core = this._baselineMap(), lists = feats.map(() => ({})), cards = {};
      const note = (c) => {
        const k = c.card_name + '|' + (c.card_type || 'Other');
        if (!cards[k]) cards[k] = c;
        return k;
      };
      this._baselineCards().forEach(note);
      feats.forEach((f, i) => (f.decklist || []).forEach(c => {
        const k = note(c);
        lists[i][k] = (lists[i][k] || 0) + (Number(c.quantity) || 0);
      }));
      return Object.keys(cards).map(k => {
        const base = core[k] || 0, n = lists.map(l => l[k] || 0);
        return { key: k, card: cards[k], base, n, far: n.reduce((s, v) => s + Math.abs(v - base), 0) };
      }).filter(r => r.far > 0).sort((a, b) => b.far - a.far || String(a.card.card_name).localeCompare(String(b.card.card_name)));
    },
    _city(name) { return String(name || '').replace(/^(Regional|International|World) Championship\s+/, ''); },
    _city3(name) {
      if (/^World Championship/.test(name || '')) return 'WLD';
      const city = this._city(name);
      const known = { 'San Francisco': 'SFO', 'Los Angeles': 'LAX', 'S\u00e3o Paulo': 'SAO', 'Salt Lake City': 'SLC', 'San Antonio': 'SAT', 'New Orleans': 'NOL' };
      return known[city] || city.normalize('NFD').replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase();
    },
    _renderSide(body, feats) {
      const SHOWN = 12, rows = this._sideRows(feats);
      const head = (f, i) => {
        const div = String(f.division || '').toLowerCase(), word = div.charAt(0).toUpperCase() + div.slice(1);
        const say = f.name + ', ' + word + ', place ' + f.final_standing + ', ' + this._city(f.tournament_name) + '. Open the list';
        return '<span role="columnheader" class="sbs-c" data-col="' + i + '"><button type="button" class="sbs-list" data-player-id="' + f.player_id + '" aria-label="' + escapeHtml(say) + '" title="' + escapeHtml(f.name) + '">' +
          '<span class="sbs-div sbs-div--' + escapeHtml(div) + '">' + escapeHtml(word.charAt(0)) + '</span>' +
          '<span class="sbs-place">#' + Number(f.final_standing) + '</span>' +
          '<span class="sbs-city"><span class="sbs-city3">' + escapeHtml(this._city3(f.tournament_name)) + '</span><span class="sbs-cityfull">' + escapeHtml(this._city(f.tournament_name)) + '</span></span></button></span>';
      };
      const cell = (r, v, i) => {
        const what = v > r.base ? 'more' : v < r.base ? 'less' : v ? 'same' : 'none';
        const say = { more: v + ', more than the core', less: v + ', fewer than the core', same: v + ', as in the core', none: 'none' }[what];
        const art = what === 'more' || what === 'less' ? '<b aria-hidden="true">' + v + '</b>' : what === 'same' ? '<i aria-hidden="true"></i>' : '';
        return '<span role="cell" class="sbs-c is-' + what + '" data-col="' + i + '">' + art + '<span class="sr-only">' + say + '</span></span>';
      };
      const row = r => '<div class="sbs-row" role="row"><span role="rowheader" class="sbs-name">' +
        '<button type="button" role="button" class="sbs-card card-hoverable" data-card-key="' + escapeHtml(r.key) + '"' + this._hoverAttrs(r.card) + ' title="' + escapeHtml(r.card.card_name) + '">' +
        '<span>' + escapeHtml(r.card.card_name) + '</span></button></span>' +
        '<span role="cell" class="sbs-core' + (r.base ? '' : ' is-zero') + '">' + r.base + '</span>' +
        r.n.map((v, i) => cell(r, v, i)).join('') + '</div>';
      const rest = rows.slice(SHOWN), open = !!this._sideOpen && rest.length > 0;
      body.innerHTML = '<p class="sbs-key"><span><i class="sbs-k sbs-k--more" aria-hidden="true">2</i>Boxed: more than the core.</span> ' +
        '<span><i class="sbs-k sbs-k--less" aria-hidden="true">1</i>Underlined: fewer.</span></p>' +
        '<div class="sbs-wrap"><div class="sbs" role="table" aria-label="Cards in the ' + feats.length + ' lists, the ones that differ most first">' +
        '<div class="sbs-row sbs-head" role="row"><span role="columnheader" class="sbs-name">Card</span><span role="columnheader" class="sbs-core">Core</span>' + feats.map(head).join('') + '</div>' +
        '<div role="rowgroup">' + rows.slice(0, SHOWN).map(row).join('') + '</div>' +
        (rest.length ? '<div role="rowgroup" id="sbs-rest"' + (open ? '' : ' hidden') + '>' + rest.map(row).join('') + '</div>' : '') +
        '</div></div>' +
        (rest.length ? '<button class="btn btn-ghost btn-block" id="sbs-more" type="button" aria-expanded="' + open + '" aria-controls="sbs-rest">' + (open ? 'Show fewer' : 'Show all differences') + '</button>' : '');
      const table = body.querySelector('.sbs');
      // The whole column opens its list: the heads alone are too narrow.
      table.onclick = e => {
        const name = e.target.closest('.sbs-card');
        if (name) { this.openCardSheet(name.dataset.cardKey, name); return; }
        const col = e.target.closest('[data-col]');
        if (!col) return;
        const btn = table.querySelector('.sbs-head [data-col="' + col.dataset.col + '"] button');
        this.openPlayerList(btn.dataset.playerId, btn);
      };
      let hot = null;
      const light = col => {
        if (col === hot) return;
        hot = col;
        table.querySelectorAll('[data-col]').forEach(c => c.classList.toggle('is-hot', c.dataset.col === col));
      };
      table.onmouseover = e => { const c = e.target.closest('[data-col]'); light(c ? c.dataset.col : null); };
      table.onmouseleave = () => light(null);
      const more = body.querySelector('#sbs-more');
      if (more) more.onclick = () => {
        this._sideOpen = !this._sideOpen;
        motion.fold(body.querySelector('#sbs-rest'), this._sideOpen);
        more.textContent = this._sideOpen ? 'Show fewer' : 'Show all differences';
        more.setAttribute('aria-expanded', String(this._sideOpen));
      };
      this._cardHover.attach(body);
    },
    renderDay2Delta() {
      const d = (this.state.detail || {}).day2_delta || {};
      const summary = document.getElementById('day2-delta-summary');
      const body = document.getElementById('day2-delta-body');
      const gained = d.gained || [], lost = d.lost || [];
      if (summary) summary.textContent = d.reason === 'too_few'
        ? 'Day 2 changes'
        : 'Day 2 changes \u00b7 ' + (gained.length + lost.length ? gained.length + ' gained, ' + lost.length + ' lost' : 'no big moves');
      if (!body) return;
      if (d.reason === 'too_few') {
        body.innerHTML = '<p class="signal-empty">Fewer than 20 Day 2 lists so far. We will show this once there are enough.</p>';
        return;
      }
      const rows = (label, arr) => arr.length
        ? '<div><h3 class="signal-group-label">' + label + '</h3>' + arr.map(c =>
          '<div class="card-row flex-row card-hoverable"' + this._hoverAttrs(c) + '>' +
          '<span class="qty">' + (c.delta > 0 ? '+' : '') + Math.round(c.delta) + '</span>' +
          '<span class="name">' + escapeHtml(c.card_name) + this._setTag(c) + '</span>' +
          '<span class="adopt">' + Math.round(c.day2_freq) + '% of Day 2 lists (' + Math.round(c.all_freq) + '% overall)</span></div>').join('') + '</div>'
        : '';
      const moved = rows('Gained ground', gained) + rows('Lost ground', lost);
      body.innerHTML = moved ? '<div class="d2-cols">' + moved + '</div>' :
        '<p class="signal-empty">Day 2 lists look like everyone else\u2019s. No card moved by 10 points or more.</p>';
      this._cardHover.attach(body);
    },
    _roster() {
      const raw = (this.state.detail && this.state.detail.players) || [];
      return raw.filter(p => Number(p.day2_flag) === 1).slice().sort((a, b) =>
        (Number(a.final_standing) || Number.MAX_SAFE_INTEGER) - (Number(b.final_standing) || Number.MAX_SAFE_INTEGER));
    },
    // The deck answers without its player list (most of its weight). The list
    // comes when the page is idle, or at once when something asks for it.
    _rosterDue() {
      const d = this.state.detail;
      return !!(d && !d.players && d.roster_count != null);
    },
    _initRoster() {
      if (!this._rosterDue()) return;
      const later = window.requestIdleCallback || (fn => setTimeout(fn, 1200));
      // Quiet: whatever needs the list asks again and says so itself.
      later(() => this._needRoster().catch(() => {}), { timeout: 4000 });
    },
    _needRoster() {
      if (!this._rosterDue()) return Promise.resolve();
      const d = this.state.detail;
      if (!d.rosterAsk) {
        d.rosterFailed = false;
        d.rosterAsk = api('/api/decks/' + encodeURIComponent(this.state.archetype) + '/roster', { timeoutMs: 45000 }).then(players => {
          d.players = players || []; // kept with its answer, on screen or not
          if (this.state.detail === d) this._rosterIn();
        }).catch(e => { d.rosterAsk = null; d.rosterFailed = true; throw e; });
      }
      return d.rosterAsk;
    },
    // Fill the choices without touching a list that is already open.
    _rosterIn() {
      const sel = document.getElementById('player-select');
      if (sel) {
        const chosen = sel.value, players = this._roster();
        sel.innerHTML = this._playerOptions(players);
        sel.value = chosen;
        sel.disabled = !players.length;
      }
      this._paintBrowse();
    },
    _paintBrowse() {
      const browse = document.getElementById('players-browse');
      if (!browse) return;
      // The list opens on the header's division, so the button counts that one.
      const d = this.state.detail || {}, dv = getDivision(), one = !!dv && dv !== 'all';
      const due = this._rosterDue(), every = due ? Number(d.roster_count) : this._roster().length;
      const n = !one ? every : due ? Number(d.day2_list_count) : this._roster().filter(p => p.division === dv).length;
      browse.disabled = !every;
      browse.textContent = !every ? 'No lists to browse' : 'Browse ' + (n ? n.toLocaleString('en-US') + ' ' : '') +
        (one && n ? dv.charAt(0).toUpperCase() + dv.slice(1) + ' ' : '') + 'Day 2 lists';
    },
    // Until the list is in, the featured players are the ones that can be opened.
    _knownPlayers() {
      const d = this.state.detail || {};
      if (!this._rosterDue()) return d.players || [];
      return (d.featured_lists || []).map(f => Object.assign({ id: f.player_id, day2_flag: 1 }, f));
    },
    _playerOptions(players) {
      return '<option value="">' + (players.length ? 'Choose a Day Two player…' : 'No Day Two players available') + '</option>' +
        players.map(p => '<option value="' + escapeHtml(p.id) + '">' +
          escapeHtml(p.name || 'Unknown player') +
          (p.final_standing ? ' · #' + escapeHtml(p.final_standing) : '') +
          (p.tournament_name ? ' · ' + escapeHtml(p.tournament_name) : '') +
          (p.division ? ' · ' + escapeHtml(p.division.charAt(0).toUpperCase() + p.division.slice(1)) : '') + '</option>').join('');
    },
    // The picker was asked for before the player list came.
    _awaitRoster() {
      const d = this.state.detail, host = document.getElementById('picker-list'), ui = MetaScope.ui;
      const count = document.getElementById('picker-count'), more = document.getElementById('picker-more');
      if (count) count.textContent = '';
      if (more) more.hidden = true;
      const again = () => { if (this.state.detail === d) this.renderPickerList(); };
      if (d.rosterFailed) {
        if (host.querySelector('[data-retry]')) return;
        host.innerHTML = '<li></li>';
        ui.errorState(host.firstChild, 'the Day 2 lists', () => { d.rosterFailed = false; again(); });
        return;
      }
      if (!host.querySelector('.skel-list')) host.innerHTML = '<li>' + ui.skeleton(6, 44) + '</li>';
      if (d.pickerWaiting) return; // typing while it loads asks nothing twice
      d.pickerWaiting = true;
      const done = () => { d.pickerWaiting = false; again(); };
      this._needRoster().then(done, done);
    },
    _syncPickerChips() {
      document.querySelectorAll('#player-chips .chip').forEach(c => {
        const on = c.dataset.div ? c.dataset.div === (this.state.pickerDiv || '')
          : Number(c.dataset.top) === (this.state.pickerTop || 0);
        c.classList.toggle('is-active', on);
        c.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    },
    // split: {card, kind, name} shows the lists with a card, with a switch to
    // the lists without it (the roster minus the ids).
    openPlayerSheet(opener, onlyIds, title, split) {
      this.state.pickerTop = this.state.pickerTop || 0;
      const dv = getDivision();
      this.state.pickerDiv = dv === 'all' ? '' : dv;
      this._syncPickerChips();
      this.state.pickerShown = 50;
      this.state.pickerOnly = onlyIds ? new Set(onlyIds.map(String)) : null;
      this.state.split = split ? { card: split.card, kind: split.kind, name: split.name, side: 'with', ids: null } : null;
      const t = document.getElementById('player-sheet-title');
      if (t) t.textContent = this.state.split ? this._splitTitle(this.state.split) : title || 'All Day 2 lists';
      const search = document.getElementById('player-search');
      if (search && split) search.value = '';
      this._paintSwitch();
      const host = document.getElementById('picker-list');
      if (split && host) {
        host.innerHTML = this._pickerWait();
        const count = document.getElementById('picker-count'), more = document.getElementById('picker-more');
        if (count) count.textContent = '';
        if (more) more.hidden = true;
        this.renderPickerList(); // hides the chips the switch has no lists for
        this._loadSplit(this.state.split);
      } else this.renderPickerList();
      MetaScope.sheet.open('player-sheet', opener);
    },
    // "Runs it (407)" and "Does not (841)": both follow the chips, so the two
    // always add up to the lists on offer.
    _paintSwitch(rows) {
      const box = document.getElementById('picker-with');
      if (!box || !box.querySelectorAll) return;
      const sp = this.state.split;
      box.hidden = !sp;
      if (!sp) return;
      box.querySelectorAll('.seg-btn').forEach(b => {
        const side = b.dataset.with === '1' ? 'with' : 'without', on = sp.side === side;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        const n = sp.ids && rows ? rows.filter(p => sp.ids.has(String(p.id)) === (side === 'with')).length : null;
        b.textContent = (side === 'with' ? 'Runs it' : 'Does not') + (n == null ? '' : ' (' + n.toLocaleString('en-US') + ')');
        b.onclick = () => {
          if (!this.state.split || this.state.split.side === side) return;
          this.state.split.side = side;
          this.state.pickerShown = 50;
          const t = document.getElementById('player-sheet-title');
          if (t) t.textContent = this._splitTitle(this.state.split);
          if (!this.state.split.ids) { this._paintSwitch(); return; }
          motion.swap('#picker-list', () => this.renderPickerList(), '.picker-row', 'data-player-id');
        };
      });
    },
    renderPickerList() {
      const host = document.getElementById('picker-list');
      if (!host) return;
      if (this._rosterDue()) { this._awaitRoster(); return; }
      const searchEl = document.getElementById('player-search');
      const q = ((searchEl && searchEl.value) || '').trim().toLowerCase();
      const top = this.state.pickerTop || 0;
      const only = this.state.pickerOnly;
      const split = this.state.split;
      // The ids cover the division in the header, so the other divisions are
      // not on offer: "does not" must never mean "was not asked".
      const scope = split && getDivision() !== 'all' ? getDivision() : '';
      if (scope) this.state.pickerDiv = scope;
      document.querySelectorAll('#player-chips .chip[data-div]').forEach(c => { c.hidden = !!scope; });
      // Waiting for the lists with the card: the grey rows stay.
      if (split && !split.ids) return;
      let rows = this._roster().filter(p => {
        if (only && !only.has(String(p.id))) return false;
        if (top && !(Number(p.final_standing) > 0 && Number(p.final_standing) <= top)) return false;
        if (this.state.pickerDiv && p.division !== this.state.pickerDiv) return false;
        if (!q) return true;
        return (String(p.name || '') + ' ' + String(p.tournament_name || '')).toLowerCase().includes(q);
      });
      if (split) {
        this._paintSwitch(rows);
        rows = rows.filter(p => split.ids.has(String(p.id)) === (split.side === 'with'));
      }
      const shown = Math.min(rows.length, this.state.pickerShown || 50), num = v => v.toLocaleString('en-US');
      const count = document.getElementById('picker-count'), more = document.getElementById('picker-more');
      const dv = this.state.pickerDiv;
      const every = scope ? this._roster().filter(p => p.division === scope).length : this._roster().length;
      if (count) {
        const some = num(rows.length) + (dv ? ' ' + dv.charAt(0).toUpperCase() + dv.slice(1) : '') + (rows.length < every ? ' of ' + num(every) : '') + ' Day 2 lists';
        count.textContent = !rows.length ? '' : some + (shown < rows.length ? ', first ' + num(shown) + ' shown' : '') +
          (this.state.split ? '. Results of lists with the card, not because of it.' : '');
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
      const box = document.getElementById('list-sheet');
      if (box && box.dataset) box.dataset.scope = baselineMode ? '' : 'none';
      const bAct = document.getElementById('baseline-list-actions');
      const iAct = document.getElementById('individual-list-actions');
      if (bAct) bAct.hidden = !baselineMode;
      if (baselineMode && iAct) iAct.hidden = true;
      MetaScope.sheet.open('list-sheet', opener);
    },
    openPlayerList(id, opener) {
      const sel = document.getElementById('player-select');
      const p = this._knownPlayers().find(x => String(x.id) === String(id));
      // Coming Back to a list the page does not know yet: the player list first.
      if (!p && this._rosterDue()) { this._openWhenKnown(id, opener); return; }
      this._showPlayer(id, p || {}, opener);
    },
    _openWhenKnown(id, opener) {
      const d = this.state.detail, host = document.getElementById('individual-list');
      const gen = ++this._playerGen;
      if (host) host.innerHTML = '<div class="decklist-state decklist-state--loading" role="status">Loading selected player list…</div>';
      this._viewerChrome('Day 2 list', '', false, opener);
      // Still wanted: same page view, nothing else chosen, the sheet still up.
      const wanted = () => this.state.detail === d && gen === this._playerGen && document.getElementById('list-sheet').classList.contains('is-open');
      this._needRoster().then(() => {
        if (wanted()) this._showPlayer(id, this._roster().find(x => String(x.id) === String(id)) || {}, opener, true);
      }, () => {
        if (wanted() && host) MetaScope.ui.errorState(host, 'this list', () => this._openWhenKnown(id, opener));
      });
    },
    // `up`: the sheet is already on screen, only its words change.
    _showPlayer(id, p, opener, up) {
      const sel = document.getElementById('player-select');
      const arch = encodeURIComponent(this.state.archetype);
      const title = (p.name || 'Player') + (p.final_standing ? ' \u00b7 #' + p.final_standing : '') +
        (p.tournament_name ? ' \u00b7 ' + this._shortEvent(p.tournament_name) : '');
      const links = this._wayRow('/players/' + encodeURIComponent(id), 'See this player\u2019s rounds') + (p.tournament_id
        ? this._wayRow('/players?tournament=' + encodeURIComponent(p.tournament_id) + '&archetype=' + arch, 'See the players of this event') : '') +
        this._wayRow('/matches?archetype=' + arch, 'See the matches of this deck');
      if (sel) {
        sel.value = String(id);
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }
      if (up) {
        document.getElementById('list-sheet-title').textContent = title;
        document.getElementById('list-sheet-links').innerHTML = links;
      } else this._viewerChrome(title, links, false, opener);
    },
    openBaselineViewer(opener) {
      // Your own list once you changed it, with what differs marked; else the core.
      const build = MetaScope.deckBuild, mine = !!build && build.differs();
      const cards = mine ? build.cards() : this._baselineCards();
      if (!cards.length) return;
      const host = document.getElementById('individual-list');
      const arch = encodeURIComponent(this.state.archetype);
      ++this._playerGen;
      const total = cards.reduce((s, c) => s + c.quantity, 0);
      const links = this._wayRow('/matches?archetype=' + arch, 'See the matches of this deck');
      const title = (mine ? 'Your list, ' : 'Core list, ') + total + ' cards';
      if (this._wide()) { this.openCardView({ title, links, core: true }, opener); return; }
      this._renderDeckGallery(host, cards, { diff: mine });
      this._viewerChrome(title, links, true, opener);
    },
    _wide() { return !!window.matchMedia('(min-width: 1024px)').matches; },
    // A way on from a list: a row with a chevron, the whole row is the target (COMPONENT-LOGIC 2, Go from a row).
    _wayRow(href, text) {
      return '<a class="item row-m" data-does="go" href="' + escapeHtml(href) + '"><span class="item-content"><span class="item-title">' + escapeHtml(text) + '</span></span>' +
        '<span class="item-actions"><i class="row-chev row-chev--go" aria-hidden="true"></i></span></a>';
    },
    // Back from "This deck's matches" brings the card view again.
    _initCardView() {
      const ui = MetaScope.ui;
      if (ui && ui.layer && ui.layer.reopens) ui.layer.reopens('deckDetail', 'openCardView', 'card-view-sheet', () => !!(this.state.detail || {}).summary);
    },
    // Card view on a wide screen: a popup of 960 px, 8 cards a row. It is a
    // sheet with its own shape, so from a list sheet Back returns to the list.
    // o: {title, links, core} for your own list or the core, {title} for the list on screen.
    openCardView(o, opener) {
      let el = document.getElementById('card-view-sheet');
      if (!el) {
        el = document.createElement('div');
        el.id = 'card-view-sheet'; el.className = 'sheet card-view'; el.hidden = true;
        el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-labelledby', 'card-view-title');
        el.innerHTML = '<div class="sheet-head"><span class="sheet-title" id="card-view-title" tabindex="-1">Card view</span>' +
          '<button class="sheet-close" type="button" aria-label="Close">&times;</button></div>' +
          '<div class="sheet-body"><div id="card-view-cards"></div></div>' +
          '<div class="sheet-footer card-view-foot"><div class="acts acts--2" role="group" aria-label="This list">' +
          '<button class="btn btn-secondary btn-xl" type="button" data-does="save" data-act="save">Save image</button>' +
          '<button class="btn btn-primary btn-xl" type="button" data-does="copy" data-act="copy">Copy list</button></div>' +
          '<nav class="item-group rows p7-ways card-view-links" aria-label="More about this list"></nav></div>';
        el.dataset.object = 'list:cards';
        document.body.appendChild(el);
      }
      const build = MetaScope.deckBuild, mine = !!o.core && !!build && build.differs();
      const cards = mine ? build.cards() : o.core ? this._baselineCards() : (o.cards || this._individualCards).map(c => Object.assign({}, c));
      if (!cards.length) return;
      const who = o.core ? null : this._individualPlayerName;
      el.querySelector('.sheet-title').textContent = o.title;
      el.dataset.scope = o.core ? '' : 'none';
      el.querySelector('.card-view-links').innerHTML = o.links || '';
      this._renderDeckGallery(el.querySelector('#card-view-cards'), cards, { diff: mine || !o.core });
      el.querySelector('[data-act=copy]').onclick = async e => {
        const btn = e.currentTarget, total = cards.reduce((t, c) => t + c.quantity, 0);
        this._copyOut(this._toPtcgLiveText(cards), total, btn);
      };
      el.querySelector('[data-act=save]').onclick = e => this._downloadDeckGallery(cards.map(c => Object.assign({}, c)), this.state.archetype, who, e.currentTarget);
      MetaScope.sheet.open('card-view-sheet', opener);
      el.querySelector('.sheet-body').scrollTop = 0;
    },
    // "Start from this list" and, on a wide screen, "Card view" under a list.
    _listActions(cards, name) {
      const start = document.getElementById('start-from-list'), view = document.getElementById('individual-card-view');
      if (view) view.onclick = () => this.openCardView({ title: (name || 'Player') + '\u2019s list', cards }, view);
      if (!start) return;
      const build = MetaScope.deckBuild;
      start.hidden = !(build && build.startFrom);
      motion.unsay && motion.unsay(start);
      start.onclick = async () => {
        if (start.classList.contains('is-said')) return;
        const took = await build.startFrom(cards.map(c => Object.assign({}, c)), name);
        if (took === false) return; // "Keep mine"
        motion.say(start, '60 of 60 in your list', 0);
        const beat = 2 * (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--t-data')) || 0);
        setTimeout(() => { if (start.isConnected) this._toBuild(); motion.unsay && motion.unsay(start); }, beat);
      };
    },
    // Close the sheet and stand at the list it just filled.
    _toBuild() {
      if (MetaScope.deckBuild && MetaScope.deckBuild.toEditor && !this._isEdit()) { MetaScope.deckBuild.toEditor(); return; }
      const box = document.getElementById('build-section');
      const go = () => {
        if (!box) return;
        const bar = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--topbar-h')) || 64;
        box.tabIndex = -1;
        box.focus({ preventScroll: true });
        window.scrollTo({ top: Math.max(0, box.getBoundingClientRect().top + window.scrollY - bar - 8), behavior: motion.still && motion.still() ? 'auto' : 'smooth' });
      };
      // Closing steps back in the history, which restores the old scroll first.
      if (history.state && history.state.mdLayer) window.addEventListener('popstate', () => requestAnimationFrame(() => requestAnimationFrame(go)), { once: true });
      MetaScope.sheet.close();
      if (!(history.state && history.state.mdLayer)) go();
    },
    // "Same 60 at Baltimore" above a list: asked for only when it is opened.
    _sameFor(p, id, cards) {
      const box = document.getElementById('list-same');
      if (!box || !MetaScope.sameList) return;
      MetaScope.sameList.mount(box, p && { deck: this.state.archetype, event: p.tournament_id, eventName: p.tournament_name, playerId: id, cards,
        rare: this._baselineMap() });
    },
    renderPlayerSelect() {
      const players = this._knownPlayers().filter(p => Number(p.day2_flag) === 1)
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
      sel.innerHTML = this._playerOptions(players);
      sel.disabled = !players.length;
      sel.onchange = async () => {
        const id = sel.value;
        const requestGen = ++this._playerGen;
        const loadGen = this._loadGen;
        this._individualCards = [];
        this._individualPlayerName = '';
        this._sameFor(null);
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
          if (copyBtn) { copyBtn.hidden = false; copyBtn.disabled = false; copyBtn.textContent = 'Copy list'; }
          if (downBtn) {
            downBtn.hidden = false;
            downBtn.disabled = false;
            downBtn.textContent = 'Save image';
          }
          this._listActions(cards, this._individualPlayerName);
          this._sameFor(players.find(p => String(p.id) === String(id)) || featured, id, cards);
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

  // ---------- History behind the tiles, and real rounds ----------
  // Two sheets of the deck page: a tile's story first in #verdict-sheet, and the
  // tab "By round" in #round-sheet. `page` is MetaScope.deckDetail.
  MetaScope.deckStory = {
    EVENTS: 4, PLAYERS: 30,     // a picture needs 4 events with 30 players of the deck
    GAMES: 100, MEETINGS: 100,  // under these an event is hollow and a round is grey
    TITLES: { field: 'Vs the field', tier: 'Tier', trend: 'Field share', day2: 'Make Day 2' },
    _seq: 0, _bySeq: 0,

    _url(arch, what) { return '/api/decks/' + encodeURIComponent(arch) + (what || '') + '?division=' + getDivision() + (what ? '' : '&roster=0'); },
    _date(d) {
      const p = String(d || '').split('-');
      return p.length < 3 ? '' : Number(p[2]) + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(p[1]) - 1] + ' ' + p[0];
    },
    _city(e) { return e.city || e.name || 'Event'; },
    _pct(v) { return v == null ? 'none' : Number(v).toFixed(1) + '%'; },
    // The family, when this page is one of its versions.
    _family(page) {
      const f = (page.state.neighbors || {}).family;
      return f && !f.is_current && f.archetype !== page.state.archetype ? f : null;
    },
    // Days are a filter of other pages; these answers hold all of them.
    _allDays() { return getDay() === 'all' ? '' : ' Covers all days.'; },

    // ---------- One tile, its story ----------
    tile(page, key) {
      const body = document.querySelector('#verdict-sheet .sheet-body'), host = document.getElementById('verdict-story');
      const rest = document.getElementById('explain-rest'), title = document.getElementById('verdict-sheet-title');
      if (!body || !host || !rest) return;
      const seq = ++this._seq;
      const d = page.state.detail || {}, v = d.verdict, s = d.summary || {};
      const asked = document.getElementById('explain-' + key);
      const story = !!(this.TITLES[key] && v && s.player_count && !page._isUnknown());
      // Story, then the asked explanation. The rest of the glossary folds; without
      // one asked number all of it stands open.
      const more = rest.parentNode;
      ['field', 'tier', 'trend', 'day2', 'sample'].forEach(k => { const e = document.getElementById('explain-' + k); if (e && k !== key) (asked ? more : body).appendChild(e); });
      if (asked) body.insertBefore(asked, more);
      more.open = false; more.hidden = !asked;
      if (title) title.textContent = story ? this.TITLES[key] + ' \u00b7 ' + page._name() : 'What these numbers mean';
      host.hidden = !story;
      if (!story) { host.innerHTML = ''; return; }
      const fam = this._family(page);
      let all = null;
      if (fam && key === 'trend') all = this._pct(fam.usage_share);
      if (fam && key === 'field' && fam.field_rate != null) all = this._pct(fam.field_rate);
      const late = fam && (key === 'tier' || key === 'day2');
      host.innerHTML = '<div id="story-main"></div>' + (all || late ? '<p class="story-family" id="story-family">All versions together: <b>' + (all || '\u2026') + '</b></p>' : '');
      const main = host.querySelector('#story-main');
      if (late) this._familyLine(page, key, fam, seq);
      if (key === 'tier') { main.innerHTML = this._tier(page, v, s); return; }
      this._history(page, key, main, seq);
    },
    async _familyLine(page, key, fam, seq) {
      let text = '';
      try {
        const f = await api(this._url(fam.archetype), { timeoutMs: 45000 });
        text = key === 'tier' ? ((f.verdict || {}).tier ? f.verdict.tier_label : 'No tier')
          : Math.round(Number((f.summary || {}).day2_conversion || 0)) + '%';
      } catch (e) { /* the line stays away: the page itself is whole */ }
      const line = document.getElementById('story-family');
      if (seq !== this._seq || !line) return;
      if (text) line.querySelector('b').textContent = text; else line.remove();
    },
    async _history(page, key, main, seq) {
      const ui = MetaScope.ui;
      main.innerHTML = '<div class="story-wait">' + ui.skeleton(1, 24) + ui.skeleton(1, 238) + '</div>';
      let rows;
      try { rows = await api(this._url(page.state.archetype, '/history'), { timeoutMs: 30000 }); }
      catch (e) {
        if (seq === this._seq) ui.errorState(main, 'the history of this deck', () => this._history(page, key, main, ++this._seq));
        return;
      }
      if (seq !== this._seq) return;
      const enough = rows.filter(r => r.deck_players >= this.PLAYERS).length;
      if (enough < this.EVENTS) {
        main.innerHTML = '<p class="story-say">No picture yet: it takes ' + this.EVENTS + ' events with ' + this.PLAYERS + ' or more players of this deck, and there ' +
          (enough === 0 ? 'are none' : enough === 1 ? 'is 1' : 'are ' + enough) + '.</p>';
        return;
      }
      const d = page.state.detail || {};
      (key === 'trend' ? this._share : key === 'field' ? this._rates : this._day2).call(this, main, rows, d.verdict, d.summary);
      motion.land(main);
    },

    // ---- Share of the field, event by event.
    _share(main, rows, v) {
      const ev = rows.filter(r => r.players > 0 && r.share != null), avg = Number(v.usage_share), t = v.trend || {};
      const say = this._pct(avg) + ' over ' + ev.length + (ev.length === 1 ? ' event' : ' events') +
        ((t.recent_events || 0) < 2 ? '' : ', ' + this._pct(t.recent_share) + ' in the last ' + t.recent_events) + '.';
      const recent = ev.filter(r => r.is_recent).length;
      this._chart(main, {
        say, events: ev, values: ev.map(r => r.share).concat(avg), min: 0, max: 100,
        label: 'Field share at each event',
        key: '<li><i class="k-dot"></i>Last ' + recent + ' events</li><li><i class="k-dot k-dot--hollow"></i>Earlier</li><li><i class="k-rule"></i>Average ' + this._pct(avg) + '</li>',
        lines: [{ v: avg, cls: 'st-avg' }],
        join: r => r.share,
        mark: (r, y) => '<circle class="st-dot' + (r.is_recent ? '' : ' is-hollow') + '" cy="' + y(r.share) + '" r="4.5"/>',
        at: r => this._pct(r.share) + ' of the field',
        head: ['Event', 'Date', 'Players of this deck', 'Field share'],
        cells: r => [this._city(r), this._date(r.date), MetaScope.ui.num(r.deck_players), this._pct(r.share)],
      });
    },

    // ---- Win rate at each event, with the likely range.
    _range(r) {
      const iv = MetaScope.ui.interval(r.win_rate, r.games);
      return { lo: iv.lo, hi: iv.hi, side: iv.lo > 50 ? 'win' : iv.hi < 50 ? 'loss' : '' };
    },
    _rates(main, rows) {
      const ev = rows.filter(r => r.games > 0 && r.win_rate != null), ranges = new Map(ev.map(r => [r, this._range(r)]));
      const up = ev.filter(r => ranges.get(r).side === 'win').length, down = ev.filter(r => ranges.get(r).side === 'loss').length;
      const say = 'Clearly above 50% in ' + (up || 'none') + ' of ' + ev.length + ' events, clearly below in ' + (down || 'none') + '.';
      // The scale follows the events with enough games; a thin one's long range runs off it.
      const solid = ev.filter(r => r.games >= this.GAMES);
      const values = [50].concat(ev.map(r => r.win_rate), ...solid.map(r => [ranges.get(r).lo, ranges.get(r).hi]));
      this._chart(main, {
        say, events: ev, values, min: 0, max: 100, label: 'Win rate at each event, with its likely range',
        key: '<li><i class="k-whisker"></i>Likely range</li>' + (ev.some(r => r.games < this.GAMES) ? '<li><i class="k-dot k-dot--hollow"></i>Under ' + this.GAMES + ' games</li>' : '') +
          (up ? '<li><i class="k-dot k-dot--win"></i>Clearly above 50%</li>' : '') + (down ? '<li><i class="k-dot k-dot--loss"></i>Clearly below</li>' : ''),
        lines: [{ v: 50, cls: 'st-half' }],
        mark: (r, y) => {
          const g = ranges.get(r), a = y(g.hi), b = y(g.lo);
          return '<g class="st-ev' + (g.side ? ' is-' + g.side : '') + '"><path class="st-whisker" d="M0 ' + a + 'V' + b + 'M-3 ' + a + 'h6M-3 ' + b + 'h6"/>' +
            '<circle class="st-dot' + (r.games < this.GAMES ? ' is-hollow' : '') + '" cy="' + y(r.win_rate) + '" r="4.5"/></g>';
        },
        at: r => this._pct(r.win_rate) + ' from ' + MetaScope.ui.num(r.games) + ' games, likely ' + Math.round(ranges.get(r).lo) + ' to ' + Math.round(ranges.get(r).hi) + '%',
        head: ['Event', 'Date', 'Win rate', 'Games', 'Likely low', 'Likely high'],
        cells: r => [this._city(r), this._date(r.date), this._pct(r.win_rate), MetaScope.ui.num(r.games), this._pct(ranges.get(r).lo), this._pct(ranges.get(r).hi)],
      });
    },

    // ---- Make Day 2: the deck against the field.
    _day2(main, rows, v, s) {
      const ev = rows.filter(r => r.players > 0 && r.deck_players > 0 && r.day2_rate != null && r.field_day2_rate != null);
      const players = ev.reduce((n, r) => n + r.players, 0);
      const field = players ? ev.reduce((n, r) => n + r.field_day2_rate * r.players, 0) / players : null;
      const say = Math.round(Number(s.day2_conversion || 0)) + '% make Day 2.' + (field == null ? '' : ' The field: ' + Math.round(field) + '%.');
      this._chart(main, {
        say, events: ev, values: ev.map(r => r.day2_rate).concat(ev.map(r => r.field_day2_rate)), min: 0, max: 100,
        label: 'Share that makes Day 2 at each event',
        key: '<li><i class="k-dot"></i>This deck</li><li><i class="k-dot k-dot--field"></i>The field</li>',
        lines: [],
        mark: (r, y) => '<line class="st-link" y1="' + y(r.day2_rate) + '" y2="' + y(r.field_day2_rate) + '"/>' +
          '<circle class="st-dot is-field" cy="' + y(r.field_day2_rate) + '" r="4"/><circle class="st-dot" cy="' + y(r.day2_rate) + '" r="4.5"/>',
        at: r => this._pct(r.day2_rate) + ' made Day 2, the field ' + this._pct(r.field_day2_rate),
        head: ['Event', 'Date', 'This deck', 'The field'],
        cells: r => [this._city(r), this._date(r.date), this._pct(r.day2_rate), this._pct(r.field_day2_rate)],
      });
    },

    // 160 px high. Events sit at a share of the width, so type keeps its size.
    _chart(main, o) {
      const ev = o.events, n = ev.length;
      const lo0 = Math.min.apply(null, o.values), hi0 = Math.max.apply(null, o.values);
      const step = [1, 2, 5, 10, 20, 25, 50].find(x => Math.ceil(hi0 / x) - Math.floor(lo0 / x) <= 4) || 50;
      const lo = Math.max(o.min, Math.floor(lo0 / step) * step);
      let hi = Math.min(o.max, Math.ceil(hi0 / step) * step);
      if (hi <= lo) hi = lo + step;
      const y = v => +(8 + (hi - Math.max(lo, Math.min(hi, v))) / (hi - lo) * 124).toFixed(1);
      const LEFT = 11, slot = (99 - LEFT) / n, x = i => (LEFT + slot * (i + 0.5)).toFixed(2) + '%';
      let grid = '';
      for (let t = lo; t <= hi + 0.001; t += step) {
        if (o.lines.some(l => l.cls === 'st-half' && l.v === t)) { grid += '<text class="st-y is-half" y="' + (y(t) + 4) + '">' + t + '%</text>'; continue; }
        grid += '<line class="st-grid" x1="' + LEFT + '%" x2="100%" y1="' + y(t) + '" y2="' + y(t) + '"/><text class="st-y" y="' + (y(t) + 4) + '">' + t + '%</text>';
      }
      const cols = ev.map((r, i) => '<rect class="st-col" x="' + (LEFT + slot * i).toFixed(2) + '%" y="0" width="' + slot.toFixed(2) + '%" height="140"/>').join('');
      const lines = o.lines.map(l => '<line class="' + l.cls + '" x1="' + LEFT + '%" x2="100%" y1="' + y(l.v) + '" y2="' + y(l.v) + '"/>').join('');
      const join = o.join ? ev.slice(1).map((r, i) => '<line class="st-join" x1="' + x(i) + '" y1="' + y(o.join(ev[i])) + '" x2="' + x(i + 1) + '" y2="' + y(o.join(r)) + '"/>').join('') : '';
      const marks = ev.map((r, i) => '<svg x="' + x(i) + '" overflow="visible">' + o.mark(r, y) + '</svg>').join('');
      const ends = n ? '<text class="st-x" x="' + LEFT + '%" y="155">' + this._date(ev[0].date) + '</text><text class="st-x st-x--end" x="99%" y="155">' + this._date(ev[n - 1].date) + '</text>' : '';
      main.innerHTML = '<p class="story-say">' + o.say + '</p>' +
        '<ul class="story-key" aria-hidden="true">' + o.key + '</ul>' +
        '<div class="story-plot" tabindex="0" role="group" aria-label="' + o.label + '. Left and right arrows pick an event.">' +
          '<svg class="story-svg" width="100%" height="160" aria-hidden="true">' + cols + grid + lines + join + marks + ends + '</svg></div>' +
        '<p class="story-at" aria-live="polite"></p>' +
        '<div class="sr-only"><table><caption>' + o.label + '</caption><thead><tr>' + o.head.map(h => '<th scope="col">' + h + '</th>').join('') + '</tr></thead><tbody>' +
          ev.map(r => '<tr>' + o.cells(r).map(c => '<td>' + escapeHtml(String(c)) + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>';
      const plot = main.querySelector('.story-plot'), at = main.querySelector('.story-at'), rects = main.querySelectorAll('.st-col');
      let on = n - 1;
      const pick = i => {
        on = Math.max(0, Math.min(n - 1, i));
        rects.forEach((r, k) => r.classList.toggle('is-on', k === on));
        const r = ev[on];
        at.innerHTML = '<b>' + escapeHtml(this._city(r)) + ', ' + this._date(r.date) + '</b> ' + escapeHtml(o.at(r));
      };
      const under = e => { const b = plot.getBoundingClientRect(); pick(Math.floor(((e.clientX - b.left) / b.width * 100 - LEFT) / slot)); };
      plot.addEventListener('click', under);
      plot.addEventListener('pointermove', e => { if (e.pointerType === 'mouse') under(e); });
      plot.addEventListener('keydown', e => {
        const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
        if (step) { e.preventDefault(); pick(on + step); }
      });
      pick(on);
    },

    // ---- Tier: the three numbers the rules read, each with its lines.
    _tier(page, v, s) {
      if (!v.tier) return '<p class="story-say">No tier: we need ' + this.PLAYERS + ' players before we call it.</p>';
      const share = Number(s.usage_share != null ? s.usage_share : v.usage_share);
      const rate = v.weighted === false ? null : Number(v.field_weighted_win_rate);
      const cutKnown = Number(v.cut_slots) >= 30, cut = cutKnown ? Number(v.cut_index || 0) : null;
      let say;
      if (v.tier === 1) {
        const base = share >= 5 && rate != null && rate >= 50 && !(cutKnown && cut < 1);
        say = !base ? 'Tier 1 by its cut: ' + cut.toFixed(2) + ' times its share of the top 32, with 2% or more of the field.'
          : cutKnown ? 'Tier 1: share, win rate and cut index all reach their lines.'
            : 'Tier 1: share and win rate reach their lines.';
      } else if (v.tier === 2) {
        const short = [share < 5 && 'share', (rate == null || rate < 50) && 'win rate', cutKnown && cut < 1 && 'cut index'].filter(Boolean);
        say = 'Tier 2.' + (short.length ? ' Short of Tier 1 on ' + short.join(' and ').replace(/ and (?=.* and )/, ', ') + '.' : '');
      } else say = 'Tier 3: under the Tier 2 lines, with ' + this.PLAYERS + ' players or more.';
      // The rule reads the family's cut index on a version page too.
      const fam = this._family(page);
      // The Decks page gives a letter from 15 places, the tier counts the cut from 30: say both, so they agree.
      const slots = Number(v.cut_slots) || 0, places = slots === 1 ? ' top 32 place' : ' top 32 places';
      if (!cutKnown) say += ' ' + (fam ? 'All versions together have ' : 'It has ') + (slots || 'no') + places + (v.cut_band
        ? ', enough for a cut grade (' + v.cut_band + '). The tier counts the cut only from 30 places on.'
        : '. A cut grade needs 15, and the tier counts the cut only from 30 places on.');
      const marks = [
        // 4.96 must not read as 5.0 when it is short of the 5% line.
        { name: 'Share of the field', v: share, text: [2, 5].some(l => share < l && Number(share.toFixed(1)) >= l) ? share.toFixed(2) + '%' : this._pct(share), lo: 0, hi: Math.max(10, Math.ceil(share * 1.15 / 5) * 5), lines: [[2, '2%'], [5, '5%', true]] },
        { name: 'Win rate against this field', v: rate, text: rate == null ? '' : this._pct(rate), none: 'Too few decks met to count', lo: Math.min(40, Math.floor((rate || 50) - 2)), hi: Math.max(60, Math.ceil((rate || 50) + 2)), lines: [[48, '48%'], [50, '50%', true]] },
        { name: fam ? 'Cut index, all ' + (fam.display_name || fam.archetype) : 'Cut index', v: cut, text: cut == null ? '' : cut.toFixed(2) + 'x', none: (slots || 'No') + places + '. Counts from 30 on.', lo: 0, hi: Math.max(2, Math.ceil((cut || 0) * 1.15 * 2) / 2), lines: [[1, '1x', true], [1.5, '1.5x']] },
      ];
      const row = (m, i) => {
        const top = i * 54, at = val => ((val - m.lo) / (m.hi - m.lo) * 100).toFixed(2) + '%';
        const main = m.lines.find(l => l[2]);
        const head = '<text class="st-name" y="' + (top + 12) + '">' + escapeHtml(m.name) + '</text>';
        if (m.v == null) return head + '<text class="st-none" y="' + (top + 32) + '">' + m.none + '</text>';
        return head + '<text class="st-val" x="100%" y="' + (top + 12) + '">' + m.text + '</text>' +
          '<rect class="st-track" y="' + (top + 23) + '" width="100%" height="4" rx="2"/>' +
          m.lines.map(l => {
            const before = l[0] < main[0];
            return '<line class="st-rule' + (l[2] ? ' is-main' : '') + '" x1="' + at(l[0]) + '" x2="' + at(l[0]) + '" y1="' + (top + 17) + '" y2="' + (top + 33) + '"/>' +
              '<svg x="' + at(l[0]) + '" overflow="visible"><text class="st-tick' + (l[2] ? ' is-main' : '') + (before ? ' is-before' : '') + '" x="' + (before ? -4 : 4) + '" y="' + (top + 44) + '">' + l[1] + '</text></svg>';
          }).join('') +
          '<svg x="' + at(Math.max(m.lo, Math.min(m.hi, m.v))) + '" overflow="visible"><circle class="st-dot' + (m.v >= main[0] ? '' : ' is-hollow') + '" cy="' + (top + 25) + '" r="6"/></svg>';
      };
      return '<p class="story-say">' + say + '</p>' +
        '<ul class="story-key" aria-hidden="true"><li><i class="k-dot"></i>Reaches the Tier 1 line</li><li><i class="k-dot k-dot--hollow"></i>Short of it</li></ul>' +
        '<svg class="story-svg story-svg--tier" width="100%" height="160" aria-hidden="true">' + marks.map(row).join('') + '</svg>' +
        '<div class="sr-only"><table><caption>The numbers behind the tier</caption><thead><tr><th scope="col">Number</th><th scope="col">This deck</th><th scope="col">Lines</th></tr></thead><tbody>' +
          marks.map(m => '<tr><th scope="row">' + escapeHtml(m.name) + '</th><td>' + (m.v == null ? m.none : m.text) + '</td><td>' + m.lines.map(l => l[1] + (l[2] ? ' for Tier 1' : '')).join(', ') + '</td></tr>').join('') +
        '</tbody></table></div>';
    },

    // ---------- Round by round: the two tabs ----------
    roundTabs(page) {
      const tabs = document.getElementById('round-tabs');
      if (!tabs) return;
      this._page = page;
      if (!this._wired) {
        this._wired = true;
        tabs.addEventListener('click', e => { const b = e.target.closest('[data-tab]'); if (b) this._tab(b.dataset.tab); });
        document.getElementById('by-round-rows').addEventListener('click', e => {
          const b = e.target.closest('.br-opp');
          if (b) this._pair(b);
        });
      }
      this._tab('day');
    },
    _tab(name) {
      const sheet = document.getElementById('round-sheet') || document.getElementById('view-rounds');   // the view ?view=rounds (deck-p1.js)
      const whole = document.getElementById('round-whole'), by = document.getElementById('round-by');
      sheet.querySelectorAll('#round-tabs [data-tab]').forEach(b => {
        const on = b.dataset.tab === name;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      const was = by.hidden ? 'day' : 'rounds';
      whole.hidden = name !== 'day';
      by.hidden = name !== 'rounds';
      const foot = sheet.querySelector('.sheet-footer, [data-round-foot]'), sbody = sheet.querySelector('.sheet-body');
      if (foot) foot.hidden = name !== 'day';
      if (was !== name) {
        if (sbody) sbody.scrollTop = 0;
        motion.land(name === 'day' ? whole : by);
      }
      if (name === 'rounds') this._byRound(this._page);
    },
    async _byRound(page) {
      const ui = MetaScope.ui, head = document.getElementById('by-round-head'), host = document.getElementById('by-round-rows');
      const seq = ++this._bySeq, key = this._url(page.state.archetype, '/by-round') + '|' + page._eventsKey();
      if (host.dataset.key === key) return;
      host.dataset.key = '';
      head.innerHTML = ui.skeleton(1, 44);
      host.innerHTML = ui.skeleton(9, 44);
      let rows, events;
      try {
        [rows, events] = await Promise.all([api(this._url(page.state.archetype, '/by-round'), { timeoutMs: 30000 }),
          api(this._url(page.state.archetype, '/history'), { timeoutMs: 30000 })]);
      } catch (e) {
        if (seq !== this._bySeq) return;
        head.innerHTML = '';
        ui.errorState(host, 'the rounds', () => this._byRound(page));
        return;
      }
      if (seq !== this._bySeq) return;
      host.dataset.key = key;
      if (!rows.length) {
        head.innerHTML = '';
        host.innerHTML = '<p class="signal-empty">No rounds recorded for this deck here.</p>';
        return;
      }
      const n = events.filter(e => e.deck_players > 0).length, line = this.headline(rows);
      head.innerHTML = (line ? '<p class="br-lead">' + escapeHtml(line) + '</p>' : '') +
        '<p class="br-say">What ' + escapeHtml(page._name()) + ' players really met, round by round, in ' + n + (n === 1 ? ' event' : ' events') +
        '. Later rounds are among players still in.' + this._allDays() + '</p>';
      host.innerHTML = this._roundRows(page, rows);
      motion.land(host);
    },
    // The one rule: the most met deck of Day 1, its share in round 1 against the
    // last Day 1 round. Two sample test: z of 3 or more and 3 points or more.
    headline(rows) {
      const day1 = rows.filter(r => r.day === 1);
      if (day1.length < 2) return '';
      const a = day1[0], b = day1[day1.length - 1];
      // Meetings against known decks, which the shares are of.
      const known = r => { const o = r.opponents[0]; return o && o.share ? o.meetings * 100 / o.share : 0; };
      const n1 = known(a), n2 = known(b);
      if (n1 < this.MEETINGS || n2 < this.MEETINGS) return 'Too few games to say how the field changes.';
      const total = {};
      day1.forEach(r => r.opponents.forEach(o => { total[o.opponent] = (total[o.opponent] || 0) + o.meetings; }));
      const top = Object.keys(total).sort((x, y) => total[y] - total[x])[0];
      const from = a.opponents.find(o => o.opponent === top), to = b.opponents.find(o => o.opponent === top);
      if (!from || !to) return '';
      const p1 = from.share / 100, p2 = to.share / 100, p = (p1 * n1 + p2 * n2) / (n1 + n2);
      const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n2));
      if (se && Math.abs(p2 - p1) / se >= 3 && Math.abs(to.share - from.share) >= 3) {
        return (to.display_name || top) + (p2 > p1 ? ' grows' : ' drops') + ' from ' + Math.round(from.share) + '% in round ' + a.round +
          ' to ' + Math.round(to.share) + '% in round ' + b.round + '.';
      }
      return 'The field hardly changes from round ' + a.round + ' to round ' + b.round + '.';
    },
    // Win rate in the colours of the matrix; grey under 100 meetings.
    _chip(rate, meetings, mirror) {
      if (mirror || rate == null) return '<span class="br-win br-win--none"' + (mirror ? ' title="The mirror is even by its nature"' : '') + '>\u2014</span>';
      return '<span class="br-win ' + (meetings < this.MEETINGS ? 'br-win--thin' : 'ver-rate--' + MetaScope.ui.step(rate)) + '">' + this._pct(rate) + '</span>';
    },
    _roundRows(page, rows) {
      const most = Math.max.apply(null, rows.map(r => r.still_in)) || 1, num = v => MetaScope.ui.num(v);
      const mine = page.state.archetype;
      const name = o => o.opponent === mine ? 'Mirror' : o.display_name || o.opponent;
      const chev = '<svg class="br-chev" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M2 4l4 4 4-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      let day = 1;
      return '<div class="br-cols" aria-hidden="true"><span></span><span>Most met, share of games</span><span>Win rate</span></div>' +
        rows.map(r => {
          const label = r.day !== day ? '<h3 class="br-day">' + (r.day ? 'Day ' + r.day : 'Day 1 at some events, Day 2 at others') + '</h3>' : '';
          day = r.day;
          const top = r.opponents.slice(0, 3);
          const aria = 'Round ' + r.round + ', ' + num(r.still_in) + ' players still in. Win rate ' + this._pct(r.win_rate) + (r.thin ? ', too few games to call' : '') +
            '. Most met: ' + top.map(o => name(o) + ' ' + this._pct(o.share)).join(', ') + '.';
          return label + '<details class="br-row' + (r.thin ? ' is-thin' : '') + '" data-round="' + r.round + '">' +
            '<summary aria-label="' + escapeHtml(aria) + '">' +
              '<span class="br-r"><b>R' + r.round + '</b><span class="br-in" title="' + num(r.still_in) + ' players still in"><i style="width:' + Math.max(2, r.still_in / most * 100).toFixed(1) + '%"></i></span></span>' +
              '<span class="br-top">' + top.map(o => '<span><em>' + escapeHtml(name(o)) + '</em><b>' + this._pct(o.share) + '</b></span>').join('') + '</span>' +
              this._chip(r.win_rate, r.meetings) + chev +
            '</summary><div class="br-more"><p>' + num(r.still_in) + ' players still in, ' + num(r.meetings) + ' opponents met. Each deck: share of games, then win rate.</p>' +
              r.opponents.map(o => '<button type="button" class="br-opp" aria-haspopup="dialog" data-opp="' + escapeHtml(o.opponent) + '" data-name="' + escapeHtml(o.display_name || o.opponent) +
                  '" data-round="' + r.round + '" data-share="' + o.share + '"><span class="br-name">' + escapeHtml(name(o)) + '</span><span class="br-share">' + this._pct(o.share) + '</span>' +
                  this._chip(o.win_rate, o.meetings, o.opponent === mine) +
                  '<svg class="br-chev" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M4 2l4 4-4 4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></button>').join('') +
            '</div></details>';
        }).join('');
    },
    _pair(b) {
      const page = this._page, opp = b.dataset.opp;
      const extra = opp === page.state.archetype ? page._mirrorPair() : { opponentName: b.dataset.name };
      extra.meet = 'In round ' + b.dataset.round + ', ' + Number(b.dataset.share).toFixed(1) + '% of games were against it. The numbers above cover every round.';
      page.openPair(opp, b, extra, 'family');
    },
  };

  // ---------- Your 60: the deck list builder ----------
  // One list per deck: { "name|type": { n, set, number, alt: [other prints] } }.
  // It starts as the core and is kept on the device only once it differs from it.
  // The deck page paints it; a stepper(key) works in any popup on the page.
  MetaScope.deckBuild = {
    // One ACE SPEC per deck. Each new set brings new ones: add them here. A name
    // missing from this list counts as a normal card, so it never blocks a deck.
    ACE_SPECS: ['Amulet of Hope', 'Awakening Drum', 'Brilliant Blender', 'Dangerous Laser', 'Deluxe Bomb',
      'Energy Search Pro', 'Enriching Energy', 'Grand Tree', 'Hero\u2019s Cape', 'Hyper Aroma', 'Legacy Energy',
      'Master Ball', 'Max Rod', 'Maximum Belt', 'Megaton Blower', 'Miracle Headset', 'Neo Upper Energy',
      'Neutralization Zone', 'Pok\u00e9 Vital A', 'Precious Trolley', 'Prime Catcher', 'Reboot Pod',
      'Scoop Up Cyclone', 'Scramble Switch', 'Secret Box', 'Sparkling Crystal', 'Survival Brace',
      'Treasure Tracker', 'Unfair Stamp'],
    KEY: 'mdBuild:v1',
    KEEP: 10,
    arch: '', list: {}, core: {}, info: {}, flex: [], fillInfo: null,
    _rec: null, _undo: null, _mine: false, _blocked: false, _saved: false, _moved: '', _detail: null,
    promote: false, // cards you hold leave the folded rows, after Fill and the like

    _page() { return MetaScope.deckDetail; },
    _key(c) { return (c.card_name || '') + '|' + (c.card_type || 'Other'); },
    _nameOf(key) { return key.slice(0, key.lastIndexOf('|')); },
    _norm(name) { return String(name).replace(/'/g, '\u2019').toLowerCase(); },
    isAce(name) { const n = this._norm(name); return this.ACE_SPECS.some(a => this._norm(a) === n); },
    isBasic(name) { return /^(basic )?(grass|fire|water|lightning|psychic|fighting|darkness|metal) energy$/i.test(name); },
    // The key of a card: "name|type", "name|" or the name alone.
    resolve(cardKey) {
      const s = String(cardKey || ''), cut = s.lastIndexOf('|');
      const name = cut < 0 ? s : s.slice(0, cut), type = cut < 0 ? '' : s.slice(cut + 1);
      if (type) return s;
      return Object.keys(this.info).find(k => this._nameOf(k) === name) || name + '|Other';
    },
    _n(key, list) { const e = (list || this.list)[key]; return e ? e.n : 0; },
    count(cardKey) { return this._n(this.resolve(cardKey)); },
    named(name, list) {
      const l = list || this.list;
      return Object.keys(l).reduce((s, k) => s + (this._nameOf(k) === name ? l[k].n : 0), 0);
    },
    total(list) { const l = list || this.list; return Object.keys(l).reduce((s, k) => s + l[k].n, 0); },
    differs() {
      return Object.keys(Object.assign({}, this.core, this.list)).some(k => this._n(k) !== this._n(k, this.core));
    },
    // Card rows of the list on screen, ready for copying and drawing.
    cards() {
      if (!(this._page().state.detail || {}).consensus) return [];
      const out = [];
      Object.keys(this.list).forEach(key => {
        const e = this.list[key], name = this._nameOf(key), type = key.slice(name.length + 1);
        const prints = [e].concat(e.alt || []);
        let rest = e.n - (e.alt || []).reduce((s, p) => s + p.n, 0);
        prints.forEach((p, i) => {
          const q = i ? p.n : rest;
          if (q > 0) out.push({ card_name: name, card_type: type, quantity: q, set_code: p.set || null, card_number: p.number || null });
        });
      });
      return out;
    },

    // ----- where the list comes from -----
    // Called on every paint of the section: the core of the chosen scope, and
    // the saved list of this deck when there is one.
    sync() {
      const page = this._page(), detail = page.state.detail || {}, arch = page.state.archetype;
      if (arch !== this.arch) {
        this.arch = arch; this.list = {}; this._rec = null; this._undo = null; this._mine = false; this.fillInfo = null;
        // A list taken on the deck page and opened in the editor keeps its one way back.
        try { const kept = JSON.parse(sessionStorage.getItem('mdBuildUndo') || 'null'); sessionStorage.removeItem('mdBuildUndo'); if (kept && kept.arch === arch && page._isEdit && page._isEdit()) { this._undo = kept.undo; this._mine = true; } } catch (e) { /* private mode */ }
      }
      if (detail !== this._detail) { this._detail = detail; this.promote = false; }
      this.flex = (detail.core || {}).flex || detail.consensus_variations || [];
      const note = (c, extra) => {
        const k = this._key(c);
        this.info[k] = Object.assign({ set: c.set_code || null, number: c.card_number || null }, this.info[k], extra);
        return k;
      };
      this.info = {};
      this.core = {};
      page._baselineCards().forEach(c => { const k = note(c); this.core[k] = { n: c.quantity, set: c.set_code || null, number: c.card_number || null }; });
      this.flex.forEach(c => note(c, { flex: c }));
      (detail.featured_lists || []).forEach(f => (f.decklist || []).forEach(c => note(c)));
      if (this._link != null) setTimeout(() => this._openLink(), 0); // a list from the address waits for the page
      this.sig = Object.keys(this.core).sort().map(k => this.core[k].n + k).join(';');
      let rec = null;
      try { rec = (JSON.parse(localStorage.getItem(this.KEY) || '{}') || {})[arch] || null; }
      catch (e) { this._blocked = true; }
      if (this._blocked) rec = this._rec; // not kept, but still here
      // A list from another visit or another division says so, for the whole view.
      this._saved = !!(rec && rec.cards) && (!this._mine || rec.division !== getDivision());
      this._moved = !this._saved ? ''
        : rec.division !== getDivision() ? ' Made in ' + rec.division.charAt(0).toUpperCase() + rec.division.slice(1) + '.'
          : rec.sig !== this.sig ? ' The core has changed since you saved this.' : '';
      if (rec && rec.cards) {
        this._rec = rec;
        this.list = this._clone(rec.cards);
        this.fillInfo = rec.fill ? this._clone(rec.fill) : null;
      } else {
        this._rec = null; this.fillInfo = null;
        this.list = this._clone(this.core);
      }
    },
    _clone(o) { return JSON.parse(JSON.stringify(o)); },
    // Saved only while it differs from the core; the last ten decks are kept.
    _persist() {
      const keep = this.differs();
      this._rec = keep ? {
        at: Date.now(), division: this._rec && this._rec.division || getDivision(), sig: this.sig,
        cards: this._clone(this.list), fill: this.fillInfo ? this._clone(this.fillInfo) : null,
      } : null;
      try {
        const all = JSON.parse(localStorage.getItem(this.KEY) || '{}') || {};
        if (keep) all[this.arch] = this._rec; else delete all[this.arch];
        Object.keys(all).sort((a, b) => (all[b].at || 0) - (all[a].at || 0)).slice(this.KEEP).forEach(k => delete all[k]);
        localStorage.setItem(this.KEY, JSON.stringify(all));
        this._blocked = false;
      } catch (e) { this._blocked = true; }
    },

    // ----- rules -----
    // Why one more copy is not possible, or '' when it is.
    why(key, list) {
      return this.total(list || this.list) >= 60 ? '60 of 60. Take one out first.' : this._limit(key, list);
    },
    // The rules of the game, whatever the total.
    _limit(key, list) {
      const l = list || this.list, name = this._nameOf(key);
      if (this.isAce(name)) {
        const has = Object.keys(l).find(k => l[k].n > 0 && this.isAce(this._nameOf(k)));
        if (has) return 'One ACE SPEC per deck. ' + this._nameOf(has) + ' is in.';
      }
      if (!this.isBasic(name) && this.named(name, l) >= 4) return 'Four copies of ' + name + ' at most.';
      return '';
    },
    // k copies more (or less) of one print of a card.
    _add(key, print, k, list) {
      const l = list || this.list;
      const p = print || this.info[key] || {};
      let e = l[key];
      if (!e) e = l[key] = { n: 0, set: p.set || null, number: p.number || null };
      const same = x => (x.set || null) === (p.set || null) && String(x.number || '') === String(p.number || '');
      if (k > 0) {
        if (!e.n) { e.set = p.set || e.set; e.number = p.number || e.number; delete e.alt; }
        else if (print && !same(e)) {
          const a = (e.alt = e.alt || []).find(same);
          if (a) a.n += k; else e.alt.push({ n: k, set: p.set || null, number: p.number || null });
        }
        e.n += k;
      } else {
        for (let i = 0; i < -k && e.n > 0; i++) {
          const last = e.alt && e.alt[e.alt.length - 1];
          if (last) { last.n -= 1; if (!last.n) e.alt.pop(); if (!e.alt.length) delete e.alt; }
          e.n -= 1;
        }
      }
    },
    // At 60 the plus still answers: it asks which card goes out for this one.
    _swaps(key) { return this.total() === 60 && !this._limit(key); },
    _off(key, d) { return d < 0 ? !this._n(key) : !!this.why(key) && !this._swaps(key); },
    step(cardKey, d, btn) {
      const key = this.resolve(cardKey);
      if (!(this._page().state.detail || {}).consensus) return false;
      if (d > 0 && this._swaps(key)) { this.askSwap(key, btn); return false; }
      const why = d > 0 ? this.why(key) : this._n(key) ? '' : 'No ' + this._nameOf(key) + ' to take out.';
      if (why) { this._refuse(why, btn); return false; }
      this._add(key, null, d);
      this._unfill(d < 0 ? key : null);
      this._undo = null;
      this._mine = true; this.promote = true;
      this._persist();
      this._still(btn, () => this.paint());
      this._say(this._nameOf(key) + ', ' + this._n(key) + ' in your list. ' + this.total() + ' of 60.');
      return true;
    },
    // A card that Fill added and you take out again is no longer Fill's.
    _unfill(key) {
      const f = this.fillInfo;
      if (!f || !f.added) return;
      if (key && f.added[key]) { f.added[key] -= 1; if (!f.added[key]) delete f.added[key]; }
      f.edited = true;
      if (!Object.keys(f.added).length) this.fillInfo = null;
    },
    // A tile more above the row you press must not push the row from under the finger:
    // the page moves along, and what stands above slides to its new place.
    _still(btn, change) {
      const host = document.getElementById('consensus-list');
      if (!btn || !btn.getBoundingClientRect || !host.contains || !host.contains(btn) || !window.scrollBy) { change(); return; }
      const root = document.documentElement, y = btn.getBoundingClientRect().top;
      root.style.overflowAnchor = 'none';
      change();
      const by = btn.getBoundingClientRect().top - y;
      if (Math.abs(by) > 1) {
        window.scrollBy({ top: by, behavior: 'instant' });
        if (motion.still && !motion.still()) document.querySelectorAll('#build-section > .card-head, #consensus-list > .core-head, #consensus-list > .core-grid').forEach(e =>
          e.animate([{ transform: 'translateY(' + by + 'px)' }, { transform: 'none' }], { duration: 200, easing: 'cubic-bezier(.4,0,.2,1)' }));
      }
      requestAnimationFrame(() => requestAnimationFrame(() => { root.style.overflowAnchor = ''; }));
    },
    // Your cards for "Take out which card?": the flex cards fewest lists run
    // first, then the core, the ones fewest lists agree on first.
    _swapRows(key) {
      const page = this._page(), core = {};
      page._baselineCards().forEach(c => { core[this._key(c)] = c; });
      const rows = Object.keys(this.list).filter(k => k !== key && this._n(k)).map(k => {
        const n = this._n(k), base = this._n(k, this.core), c = (this.info[k] || {}).flex;
        const at = c ? (c.quantity_options || []).reduce((t, q) => t + (Number(q.quantity) >= n ? Number(q.frequency) || 0 : 0), 0) || (n > base ? 0 : page._flexPct(c)) : 0;
        const inCore = n <= base, agree = core[k] ? Number(core[k].quantity_agreement) || 100 : 0;
        return { k, n, inCore, share: inCore ? agree : at,
          note: inCore ? 'In the core' : at ? page._shareText(at) + ' run ' + (n > 1 ? n + ' or more' : 'it') : 'Your own pick' };
      });
      return rows.sort((a, b) => a.inCore - b.inCore || a.share - b.share || a.k.localeCompare(b.k));
    },
    askSwap(key, opener) {
      let el = document.getElementById('build-swap-sheet');
      if (!el) {
        el = document.createElement('div');
        el.id = 'build-swap-sheet'; el.className = 'sheet sheet--dialog'; el.hidden = true; el.dataset.scope = 'none';
        el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-labelledby', 'build-swap-title');
        el.innerHTML = '<div class="sheet-head"><span class="sheet-title" id="build-swap-title" tabindex="-1">Take out which card?</span>' +
          '<button class="sheet-close" type="button" aria-label="Close">&times;</button></div>' +
          '<div class="sheet-body"><p class="bd-ask t-body" id="build-swap-text"></p><div class="item-group rows rows--flat" id="build-swap-list"></div></div>';
        document.body.appendChild(el);
      }
      const name = this._nameOf(key), list = el.querySelector('#build-swap-list');
      el.querySelector('#build-swap-text').textContent = 'Your 60 is full. One ' + name + ' takes the place of the card you pick.';
      list.innerHTML = this._swapRows(key).map(r => {
        const e = this.list[r.k], out = this._nameOf(r.k);
        return '<button type="button" class="item row-m" data-does="commit" data-bd-out="' + escapeHtml(r.k) + '" aria-label="' + escapeHtml('Take out one ' + out + ', you have ' + r.n + '. ' + r.note) + '">' +
          '<span class="item-media art"><img class="arch-thumb arch-thumb-ph" width="245" height="342" alt="" loading="lazy"' + MetaScope.utils.cardImageAttrs({ card_name: out, card_set: e.set, card_number: e.number }) + '></span>' +
          '<span class="item-content"><span class="item-title">' + escapeHtml(out) + '</span><span class="item-desc">' + escapeHtml(r.note) + '</span></span>' +
          '<span class="item-actions"><span class="row-num">' + r.n + '</span><i class="row-chev row-chev--go" aria-hidden="true"></i></span></button>';
      }).join('');
      MetaScope.utils.fadeInImages(list);
      list.onclick = e => {
        const b = e.target.closest('[data-bd-out]');
        if (!b) return;
        list.onclick = null; // one press, one card
        this.swap(b.dataset.bdOut, key, opener);
        MetaScope.sheet.back();
      };
      MetaScope.sheet.open('build-swap-sheet', opener);
      el.querySelector('.sheet-body').scrollTop = 0;
    },
    swap(out, key, btn) {
      if (!this._n(out)) return;
      const undo = { list: this._clone(this.list), fill: this.fillInfo ? this._clone(this.fillInfo) : null, text: 'Out: ' + this._nameOf(out) + '. In: ' + this._nameOf(key) + '.' };
      this._add(out, null, -1);
      this._add(key, null, 1);
      this._unfill(out);
      this._undo = undo; this._mine = true; this.promote = true;
      this._persist();
      this._still(btn, () => this.paint());
      document.querySelectorAll('#consensus-list [data-bd-cell]').forEach(t => { if (t.dataset.bdCell === out || t.dataset.bdCell === key) motion.tint(t); });
      this._say(undo.text + ' ' + this.total() + ' of 60.');
    },
    _refuse(why, btn) {
      motion.refuse(btn);
      const box = btn && btn.closest && btn.closest('.bd-pick');
      const at = box ? box.querySelector('.bd-why') : document.getElementById('bd-line');
      // The line comes back as it is now, so a number still ticking lands first.
      const n = at && at.querySelector && at.querySelector('.bd-n');
      if (n) n.textContent = n._to = String(this.total());
      if (at) motion.say(at, why, 2400);
      this._say(why);
    },
    _say(text) {
      let el = document.getElementById('bd-live');
      if (!el && document.body) {
        el = document.createElement('p');
        el.id = 'bd-live'; el.className = 'sr-only'; el.setAttribute('aria-live', 'polite');
        document.body.appendChild(el);
      }
      if (el) el.textContent = text;
    },

    // ----- fill from one real list -----
    _candidates() {
      const mine = getDivision();
      return ((this._page().state.detail || {}).featured_lists || []).map(f => {
        const have = {};
        (f.decklist || []).forEach(c => { have[c.card_name] = (have[c.card_name] || 0) + Number(c.quantity || 0); });
        return { f, have, size: Object.keys(have).reduce((s, n) => s + have[n], 0) };
      }).filter(x => x.size === 60).map(x => {
        const names = new Set(Object.keys(this.list).map(k => this._nameOf(k)));
        x.lacks = Array.from(names).reduce((s, n) => s + Math.max(0, this.named(n) - (x.have[n] || 0)), 0);
        x.other = mine !== 'all' && x.f.division !== mine ? 1 : 0;
        return x;
      }).sort((a, b) => a.lacks - b.lacks || a.other - b.other ||
        (Number(a.f.final_standing) || 1e9) - (Number(b.f.final_standing) || 1e9) ||
        (Number(b.f.event_size) || 0) - (Number(a.f.event_size) || 0));
    },
    // Adds what `cand` has and you have not, most common first, until 60.
    _take(cand, added, prints) {
      const rank = {};
      this.flex.forEach((c, i) => { rank[c.card_name] = i; });
      const rows = cand.f.decklist.slice().sort((a, b) =>
        (rank[a.card_name] != null ? rank[a.card_name] : 999) - (rank[b.card_name] != null ? rank[b.card_name] : 999) ||
        String(a.card_name).localeCompare(String(b.card_name)));
      const printsOf = {};
      rows.forEach(c => { printsOf[c.card_name] = (printsOf[c.card_name] || 0) + 1; });
      rows.forEach(c => {
        const name = c.card_name, key = this._key(c), print = { set: c.set_code || null, number: c.card_number || null };
        // One print in the real list: your copies of the card take that print too.
        const e = this.list[key];
        if (printsOf[name] === 1 && e && e.n && !e.alt && print.set && this.named(name) <= cand.have[name] && (e.set !== print.set || e.number !== print.number)) {
          prints[key] = prints[key] || { set: e.set, number: e.number };
          e.set = print.set; e.number = print.number;
        }
        let k = Math.min(Number(c.quantity) || 0, cand.have[name] - this.named(name));
        while (k-- > 0 && !this.why(key)) {
          this._add(key, print, 1);
          added[key] = (added[key] || 0) + 1;
        }
      });
    },
    // No list of 60: the usual counts, the copy most lists run first.
    _takeUsual(added) {
      const next = () => {
        let best = null;
        this.flex.forEach(c => {
          const key = this._key(c), have = this._n(key);
          if (have >= (Number(c.max_quantity) || 4) || this.why(key)) return;
          const share = (c.quantity_options || []).reduce((s, q) => s + (q.quantity > have ? Number(q.frequency) || 0 : 0), 0) ||
            (have ? 0 : Number(c.frequency) || 0);
          if (share > 0 && (!best || share > best.share)) best = { key, share };
        });
        return best;
      };
      for (let b = next(); b; b = next()) { this._add(b.key, null, 1); added[b.key] = (added[b.key] || 0) + 1; }
    },
    _takeBack() {
      const f = this.fillInfo;
      if (!f) return;
      Object.keys(f.added || {}).forEach(k => this._add(k, null, -f.added[k]));
      Object.keys(f.prints || {}).forEach(k => { if (this.list[k]) Object.assign(this.list[k], f.prints[k]); });
      Object.keys(this.list).forEach(k => { if (!this.list[k].n && !this.core[k]) delete this.list[k]; });
      this.fillInfo = null;
    },
    fill(tried) {
      if (this.total() >= 60) return;
      const all = this._candidates();
      tried = tried || [];
      let cand = all.find(x => !tried.includes(x.f.player_id));
      if (!cand && all.length) { tried = tried.slice(-1); cand = all.find(x => !tried.includes(x.f.player_id)) || all[0]; }
      const added = {}, prints = {}, need = 60 - this.total();
      if (cand) this._take(cand, added, prints);
      const fromList = Object.keys(added).length > 0;
      if (this.total() < 60) this._takeUsual(added);
      const f = cand && cand.f;
      this.fillInfo = {
        added, prints, edited: false, core: Math.max(0, 60 - this.total(this.core)), need,
        id: f ? f.player_id : null, tried: tried.concat(f ? [f.player_id] : []),
        name: fromList ? f.name : '', place: fromList ? f.final_standing : null,
        event: fromList ? this._page()._shortEvent(f.tournament_name).replace(/^International Championship\s+/i, '') : '',
      };
    },
    // Fill, or the next list in place of the last one.
    runFill(another) {
      if (!another && this.total() >= 60) return;
      const before = this._snapshot(), tried = another && this.fillInfo ? this.fillInfo.tried : [];
      if (another) {
        if (this._candidates().length < 2) { motion.refuse(document.getElementById('bd-link')); return; }
        this._takeBack();
      }
      this.fill(tried);
      this._undo = null; this._mine = true; this.promote = true;
      this._persist();
      this._repaint(before);
      this._say(this.total() + ' of 60. ' + this.who());
    },
    _ordinal(n) {
      const t = n % 100;
      return n + (t > 10 && t < 14 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
    },
    // Who the filled cards came from.
    who() {
      const f = this.fillInfo;
      if (!f) return '';
      if (f.start) return f.link ? 'Started from the list in a link.' : f.label ? 'Started from ' + f.label + '.' : 'Started from ' + f.name + '\u2019s list.';
      const n = Object.keys(f.added || {}).reduce((s, k) => s + f.added[k], 0);
      if (!f.name) return 'Last ' + n + ' by how often they are played. No full list to follow.';
      const from = f.name + (f.place ? ', ' + this._ordinal(Number(f.place)) : '') + (f.event ? ', ' + f.event : '') + '.';
      if (f.edited) return n + (n === 1 ? ' card' : ' cards') + ' from ' + from;
      return (n < f.core ? n + ' of the last ' + f.core : 'Last ' + n) + ' from ' + from;
    },

    reset() {
      const before = this._snapshot();
      this._undo = { list: this._clone(this.list), fill: this.fillInfo };
      this.list = this._clone(this.core);
      this.fillInfo = null; this._mine = false; this._saved = false; this._moved = ''; this.promote = false;
      this._persist();
      this._repaint(before);
      this._say('Back to the core. ' + this.total() + ' of 60.');
    },
    undo() {
      if (!this._undo) return;
      const before = this._snapshot();
      this.list = this._undo.list; this.fillInfo = this._undo.fill;
      this._undo = null; this._mine = true; this.promote = true;
      this._persist();
      this._repaint(before);
      this._say('Your list is back. ' + this.total() + ' of 60.');
    },

    // All 60 of a real list. With changes of your own it asks first.
    // Resolves to true when the list was taken over.
    _listFrom(cards) {
      const next = {};
      (cards || []).forEach(c => {
        const q = Number(c.quantity) || 0, key = this._key(c);
        if (q > 0) this._add(key, { set: c.set_code || null, number: c.card_number || null }, q, next);
      });
      return next;
    },
    _takeList(next, from) {
      const before = this._snapshot();
      // A list that arrives by name (Best lists) can always be undone, also over the untouched core.
      const old = this.differs() || (from && from.label) ? { list: this._clone(this.list), fill: this.fillInfo, start: true } : null;
      Object.keys(this.core).forEach(k => { if (!next[k]) next[k] = Object.assign({}, this.core[k], { n: 0 }); });
      this.list = next;
      this.fillInfo = Object.assign({ start: true, name: 'a player', added: {}, tried: [] }, from);
      this._undo = old; this._mine = true; this.promote = true;
      this._persist();
      this._repaint(before);
      this._say(this.total() + ' of 60 in your list.');
    },
    // The editor is a view with its own address: /decks/<deck>?view=edit. Back returns to the deck page.
    toEditor() {
      const page = this._page();
      if (page._isEdit()) { window.scrollTo({ top: 0, behavior: 'instant' }); return; }
      try { if (this._undo) sessionStorage.setItem('mdBuildUndo', JSON.stringify({ arch: this.arch, undo: this._undo })); } catch (e) { /* private mode */ }
      window.location.assign(page._editUrl());
    },
    // label: what your 60 names as its start ("#24 Ximena Park, Stuttgart"), when a name alone is not enough.
    startFrom(cards, name, label) {
      const next = this._listFrom(cards);
      if (!this.arch || !Object.keys(next).length) return Promise.resolve(false);
      const apply = () => this._takeList(next, label ? { name: name || 'a player', label } : name ? { name } : null);
      const same = Object.keys(Object.assign({}, next, this.list)).every(k => this._n(k, next) === this._n(k));
      if (!this.differs() || same) { apply(); return Promise.resolve(true); }
      return this._ask(name, label).then(yes => { if (yes) apply(); return yes; });
    },
    // A list from a player and a list from a link end the same way: one question,
    // one "Use it", the list section, and Undo while nothing else changed.
    _takesPlace(what) { return what + ' the place of your own list, ' + this.total() + ' of 60. You can undo it.'; },
    _ask(name, label) {
      return MetaScope.ask({ id: 'build-replace-sheet', title: 'Use this list?', no: 'Keep mine', yes: 'Use this list',
        text: this._takesPlace(label ? label.charAt(0).toUpperCase() + label.slice(1) + ' takes' : name ? name + '\u2019s 60 cards take' : 'It takes') });
    },

    // ----- a list in the address -----
    // #build=... holds the cards themselves: per set, each card's number, count and
    // a short print of its name, so it opens the same after the core has moved on.
    // Letters, digits, dash and underscore only.
    _hash(text) { let h = 0x811c9dc5; for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0; return (h ^ (h >>> 16)) & 0xffff; },
    _sum(bytes) { let a = 1, b = 0; bytes.forEach(v => { a = (a + v) % 251; b = (b + a) % 251; }); return [a, b]; },
    shareCode(cards) {
      const sets = {}, out = [1];
      (cards || []).forEach(c => { (sets[c.set_code || ''] = sets[c.set_code || ''] || []).push(c); });
      const text = t => Array.from(String(t), ch => ch.charCodeAt(0) & 0x7f);
      Object.keys(sets).sort().forEach(set => {
        out.push(set.length, ...text(set), sets[set].length);
        sets[set].forEach(c => {
          const num = String(c.card_number || ''), h = this._hash(this._key(c));
          out.push(Number(c.quantity));
          if (/^(0|[1-9]\d{0,4})$/.test(num) && Number(num) < 32768) out.push(Number(num) >> 8, Number(num) & 255);
          else out.push(0x80 | num.length, ...text(num));
          out.push(h >> 8, h & 255);
        });
      });
      out.push(...this._sum(out));
      return btoa(String.fromCharCode(...out)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    },
    // [{set, number, quantity, hash}] or null when the text is not a whole list.
    readCode(code) {
      if (!/^[A-Za-z0-9_-]{8,399}$/.test(code || '')) return null;
      let bytes;
      try { bytes = Array.from(atob(code.replace(/-/g, '+').replace(/_/g, '/')), ch => ch.charCodeAt(0)); } catch (e) { return null; }
      const check = bytes.splice(-2), sum = this._sum(bytes);
      if (check[0] !== sum[0] || check[1] !== sum[1] || bytes[0] !== 1) return null;
      let at = 1, total = 0, bad = false;
      const byte = () => { if (at >= bytes.length) bad = true; return bytes[at++] || 0; };
      const word = n => { let s = ''; for (let i = 0; i < n; i++) s += String.fromCharCode(byte()); return s; };
      const out = [];
      while (at < bytes.length && !bad) {
        const set = word(byte());
        for (let n = byte(); n > 0 && !bad; n--) {
          const quantity = byte(), first = byte();
          const number = first & 0x80 ? word(first & 0x7f) : String((first << 8) | byte());
          out.push({ set: set || null, number: number || null, quantity, hash: (byte() << 8) | byte() });
          total += quantity;
          if (!quantity) bad = true;
        }
      }
      return bad || !out.length || total > 60 ? null : out;
    },
    async share(btn) {
      const cards = this.cards();
      if (!cards.length) return;
      const code = this.shareCode(cards);
      if (code.length >= 400) { toast('This list is too long for a link. Copy it.'); return; }
      const url = window.location.origin + window.location.pathname + '#build=' + code;
      const title = this._page()._name() + ' list, ' + this.total() + ' cards';
      if (navigator.share && window.matchMedia('(pointer: coarse)').matches) {
        try { await navigator.share({ title, url }); return; }
        catch (e) { if (e && e.name === 'AbortError') return; } // else: copy it
      }
      try { await navigator.clipboard.writeText(url); motion.say(btn, 'Link copied'); toast('Link copied', 'success'); }
      catch (e) {
        // The clipboard is closed: the link stands selected in the copy sheet.
        toast('Could not copy. Copy it from here.', 'error');
        MetaScope.copySheet.open(url, btn, { title: 'Copy the link yourself', label: 'The link to your list', again: 'Copy link' });
      }
    },
    initLink() {
      const btn = document.getElementById('share-build-btn');
      if (btn) btn.addEventListener('click', () => this.share(btn));
      if (!window.addEventListener) return;
      const read = () => {
        const m = /^#build=(.*)$/.exec((window.location || {}).hash || '');
        if (!m) return;
        // Read once: a reload or a Back must not ask again.
        history.replaceState(history.state, '', window.location.pathname + window.location.search);
        this._link = m[1];
        this._openLink();
      };
      window.addEventListener('hashchange', read);
      read();
    },
    async _openLink() {
      const code = this._link, page = this._page(), detail = page.state.detail;
      if (code == null) return;
      const entries = this.readCode(code);
      if (!entries) { this._link = null; toast('This link does not hold a list', 'error'); return; }
      if (!detail || !detail.consensus) return; // sync() comes back to it
      // No list of this deck in this view: keep the link for a view that has one.
      if (!page._baselineCards().length) {
        if (this._linkSaid !== code) toast('No lists of this deck in this view. Choose more events to open the link.', 'error');
        this._linkSaid = code;
        return;
      }
      this._link = null;
      const cards = await this._nameCards(entries, detail);
      if (page.state.detail !== detail) { this._link = code; return; }
      if (cards === false) { toast('Could not look up the cards of this link. Open it again.', 'error'); return; }
      if (!cards) { toast('This link holds a card this deck page does not know.', 'error'); return; }
      const next = this._listFrom(cards);
      if (Object.keys(Object.assign({}, next, this.list)).every(k => this._n(k, next) === this._n(k))) { toast('This list from a link is already on screen.'); return; }
      this._askLink(cards, next);
    },
    // Names and types for the cards of a link: from what the page holds, else from
    // this deck in every division, else at every event.
    async _nameCards(entries, detail) {
      const known = {};
      const learn = d => [].concat(d.consensus || [], (d.core || {}).flex || d.consensus_variations || [], ...(d.featured_lists || []).map(f => f.decklist || []))
        .forEach(c => { const k = this._key(c); known[this._hash(k)] = k; });
      const all = () => entries.every(e => known[e.hash]);
      learn(detail);
      try {
        const base = '/api/decks/' + encodeURIComponent(this._page().state.archetype) + '?division=all&roster=0';
        if (!all()) learn(await api(base, { timeoutMs: 45000 }));
        if (!all()) {
          const events = await api('/api/settings/tournaments');
          learn(await api(base + '&tournament_ids=' + (events || []).map(t => t.id).join(','), { timeoutMs: 45000 }));
        }
      } catch (e) { return false; }
      if (!all()) return null;
      return entries.map(e => {
        const k = known[e.hash], name = this._nameOf(k);
        return { card_name: name, card_type: k.slice(name.length + 1), quantity: e.quantity, set_code: e.set, card_number: e.number };
      }).sort((a, b) => a.card_name.localeCompare(b.card_name));
    },
    _askLink(cards, next) {
      let el = document.getElementById('build-link-sheet');
      if (!el) {
        el = document.createElement('div');
        el.id = 'build-link-sheet'; el.className = 'sheet sheet--tall'; el.hidden = true;
        el.dataset.scope = 'none';
        el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-labelledby', 'build-link-title');
        el.innerHTML = '<div class="sheet-head"><span class="sheet-title" id="build-link-title" tabindex="-1"></span>' +
          '<button class="sheet-close" type="button" aria-label="Close">&times;</button></div>' +
          '<div class="sheet-body"><p class="bd-ask" id="build-link-text"></p><div id="build-link-cards"></div></div>' +
          '<div class="sheet-footer"><div class="acts acts--2" role="group" aria-label="This list"><button class="btn btn-secondary btn-xl" type="button" data-does="close" data-bd-link="no">Keep mine</button>' +
          '<button class="btn btn-primary btn-xl" type="button" data-does="commit" data-bd-link="yes">Use this list</button></div></div>';
        document.body.appendChild(el);
      }
      const n = this.total(next);
      el.querySelector('.sheet-title').textContent = 'A list from a link, ' + n + ' cards';
      el.querySelector('#build-link-text').textContent = this.differs()
        ? this._takesPlace('It takes')
        : this._page()._name() + '. Marks show how it differs from the core.';
      el.onclick = e => {
        const b = e.target.closest('[data-bd-link]');
        if (!b) return;
        if (b.dataset.bdLink === 'no') { MetaScope.sheet.close(); return; }
        this._takeList(next, { link: true, name: 'a link' });
        this._page()._toBuild();
      };
      this._page()._renderIndividualList(el.querySelector('#build-link-cards'), cards);
      MetaScope.sheet.open('build-link-sheet', document.getElementById('share-build-btn'));
    },

    // ----- controls -----
    // A stepper for any popup on this page: minus, "2 in your list", plus.
    stepper(cardKey) {
      const key = this.resolve(cardKey), n = this._n(key);
      return '<div class="bd-pick"><div class="bd-step bd-step--wide" role="group" aria-label="' + escapeHtml(this._nameOf(key)) + ' in your list" data-bd-key="' + escapeHtml(key) + '">' +
        this._button(key, -1) + '<span class="bd-mid t-body"><b class="bd-count t-strong">' + n + '</b> <span>in your list</span></span>' +
        this._button(key, 1) + '</div><p class="bd-why t-label">&nbsp;</p></div>';
    },
    _button(key, d) {
      const off = this._off(key, d);
      // COMPONENT-LOGIC, Step: an icon button with the raised face, 44 or more, named for screen readers.
      return '<button type="button" class="btn btn-secondary btn-icon btn-lg bd-btn" data-does="step" data-bd-step="' + d + '"' + (off ? ' aria-disabled="true"' : '') +
        ' aria-label="' + (d < 0 ? 'One less ' : 'One more ') + escapeHtml(this._nameOf(key)) + '"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">' +
        (d < 0 ? '<path d="M5 12h14"/>' : '<path d="M12 5v14M5 12h14"/>') + '</svg></button>';
    },
    _rowStepper(key) { return this._cellStepper(key); },
    // Under the picture, inside the cell: minus and plus as two halves. The count is the badge in the picture's corner.
    _cellStepper(key) {
      return '<span class="bd-step wall-step" role="group" aria-label="' + escapeHtml(this._nameOf(key)) + ' in your list" data-bd-key="' + escapeHtml(key) + '">' + this._button(key, -1) +
        '<span class="bd-count" hidden>' + this._n(key) + '</span>' + this._button(key, 1) + '</span>';
    },
    // Who filled the list, or what was swapped, with its one way back. Above the cards, apart from Copy.
    status() {
      const sub = this._sub();
      return '<div class="bd-sub" id="bd-sub"' + (sub.text ? '' : ' hidden') + '><span class="t-label" id="bd-who">' + escapeHtml(sub.text) + '</span>' +
        '<button type="button" class="btn btn-secondary btn-lg bd-link" id="bd-link" data-does="commit" data-acts-on="list:yours" data-bd-act="' + (sub.act || '') + '"' + (sub.act ? '' : ' hidden') + '>' + (sub.label || '') + '</button></div>';
    },
    // Destroy: last and apart (COMPONENT-LOGIC 2). Undo is in the line above the cards.
    resetHtml() {
      return '<div class="acts acts-apart bd-reset-box"><button type="button" class="btn btn-secondary btn-danger btn-lg btn-block bd-reset" data-does="destroy" data-acts-on="list:yours" data-bd-act="reset"' + (this.differs() ? '' : ' hidden') + '>Reset my list</button></div>';
    },
    _split() {
      const by = { pokemon: 0, trainer: 0, energy: 0 };
      Object.keys(this.list).forEach(k => {
        const t = k.slice(k.lastIndexOf('|') + 1).toLowerCase();
        by[t.indexOf('pok') === 0 ? 'pokemon' : t.indexOf('energy') === 0 ? 'energy' : 'trainer'] += this.list[k].n;
      });
      const all = Math.max(60, by.pokemon + by.trainer + by.energy);
      let left = 0;
      return Object.keys(by).map(k => {
        const w = by[k] * 100 / all, out = { k, left, w };
        left += w;
        return out;
      });
    },
    // The line under the bar: who filled it, or whose list this is.
    _sub() {
      if (this._undo) return { text: this._undo.text || (this._undo.start ? this.who() : 'Back to the core.'), act: 'undo', label: 'Undo' };
      const lost = this._blocked && this._mine ? ' This browser does not keep it.' : '';
      const f = this.fillInfo;
      if (f) return { text: this.who() + this._moved + lost, act: f.start || !f.name || this._candidates().length < 2 ? '' : 'another', label: 'Another list' };
      const r = this._rec;
      if (r && this._saved && this.differs()) {
        const day = new Date(r.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }).replace('Sept', 'Sep');
        return { text: 'Your list from ' + day + '. ' + this.total() + ' of 60.' + this._moved + lost, act: '' };
      }
      return { text: lost.trim(), act: '' };
    },
    _barState() {
      const t = this.total(), full = t >= 60;
      return {
        t, full,
        togo: t < 60 ? (60 - t) + ' to go' : t > 60 ? 'take ' + (t - 60) + ' out' : '',
        go: t === 60 ? this._copyWord() : full ? 'Full' : 'Fill ' + (60 - t),
        act: t === 60 ? 'copy' : 'fill',
      };
    },
    // Fill, and once the list is full the way out with it. A second tap on Fill copies: it can not empty the list.
    _paintGo(go, s) {
      if (go.dataset.said === s.go) return;
      if (motion.unsay) motion.unsay(go);
      go.dataset.said = s.go; go.innerHTML = s.go; go.dataset.bdAct = s.act; go.dataset.does = s.act === 'copy' ? 'copy' : 'commit';
      // One primary in a view: in the editor it is this button (Fill, then Copy); on the deck page Copy in the list's own foot.
      const cp = document.getElementById('bd-copy'); if (cp) cp.hidden = s.act === 'copy';
      if (s.full && s.act === 'fill') go.setAttribute('aria-disabled', 'true'); else go.removeAttribute('aria-disabled');
    },
    bar() {
      const s = this._barState(), sub = this._sub();
      // The counter with Fill on it. In ?view=edit it is the fixed foot of the screen: "60 of 60" and Copy stay in reach of the thumb.
      // Under 60 Fill leads and Copy stands beside it; at 60 the one button is Copy.
      return '<div class="bd-bar' + (this._page()._isEdit() && !window.matchMedia('(min-width: 1024px)').matches ? ' card' : '') + '" id="bd-bar"' + (document.getElementById('p7-bar-host') ? '' : ' data-object="list:yours"') + ' role="group" aria-label="Your list"><div class="bd-main">' +
        '<p class="bd-line" id="bd-line"><b class="t-strong"><span class="bd-n">' + s.t + '</span> of 60</b> <span class="bd-togo t-label">' + s.togo + '</span></p>' +
        '<span class="bd-meter" id="bd-meter" aria-hidden="true">' + this._split().map(x => '<i class="bd-' + x.k + '" style="left:' + x.left.toFixed(2) + '%;width:' + x.w.toFixed(2) + '%"></i>').join('') + '</span></div>' +
        '<button type="button" class="btn btn-secondary btn-lg bd-copy" id="bd-copy" data-does="copy" data-bd-act="copy"' + (s.act === 'copy' ? ' hidden' : '') + '>Copy</button>' +
        '<button type="button" class="btn btn-lg bd-go ' + (this._page()._isEdit() ? 'btn-primary' : 'btn-secondary') + '" id="bd-go" data-does="' + (s.act === 'copy' ? 'copy' : 'commit') + '" data-bd-act="' + s.act + '"' + (s.full && s.act === 'fill' ? ' aria-disabled="true"' : '') + '>' + s.go + '</button></div>';
    },

    // A count ticks to its new value. A tap that comes before the tick has ended
    // drops it first, so the number can never settle on an old one.
    _num(el, value) {
      const text = String(value), was = el._to != null ? el._to : el.textContent;
      el._to = text;
      if (was === text) return;
      el.textContent = was;
      motion.number(el, text);
    },

    // New numbers on the same elements: rows stay where they are.
    paint() {
      const all = sel => Array.from(document.querySelectorAll(sel));
      all('.bd-why, #bd-line').forEach(e => motion.unsay && motion.unsay(e));
      all('.bd-step[data-bd-key]').forEach(box => {
        const key = box.dataset.bdKey;
        const n = this._n(key), cell = box.closest('.pick-cell');
        this._num(box.querySelector('.bd-count'), n);
        box.querySelectorAll('[data-bd-step]').forEach(b => {
          const off = this._off(key, Number(b.dataset.bdStep));
          if (off) b.setAttribute('aria-disabled', 'true'); else b.removeAttribute('aria-disabled');
        });
        // A card you choose: its count is the badge in the picture's corner.
        if (cell) { const badge = cell.querySelector('.qty-badge'); if (badge) badge.textContent = n; cell.classList.toggle('is-none', !n); }
      });
      all('#consensus-list [data-bd-cell]').forEach(cell => this._paintCell(cell));
      if (this._page().paintTiles) this._page().paintTiles();
      if (this._page().paintCoreHeads) this._page().paintCoreHeads();
      const bar = document.getElementById('bd-bar');
      if (bar && bar.querySelector) {
        const s = this._barState(), sub = this._sub(), q = c => bar.querySelector(c);
        this._num(q('.bd-n'), s.t);
        q('.bd-togo').textContent = s.togo;
        document.querySelectorAll('#build-section .bd-reset').forEach(b => { b.hidden = !this.differs(); });
        this._paintGo(q('#bd-go'), s);
        const meter = q('#bd-meter');
        motion.bars(meter, () => this._split().forEach((x, i) => {
          meter.children[i].style.left = x.left.toFixed(2) + '%';
          meter.children[i].style.width = x.w.toFixed(2) + '%';
        }));
        const subBox = document.getElementById('bd-sub'), who = document.getElementById('bd-who'), link = document.getElementById('bd-link');
        if (subBox) subBox.hidden = !sub.text;
        if (who) who.textContent = sub.text;
        if (link) { link.hidden = !sub.act; link.dataset.bdAct = sub.act || ''; link.textContent = sub.label || ''; }
      }
      this.paintActions();
    },
    _paintCell(cell) {
      const key = cell.dataset.bdCell, n = this._n(key), base = this._n(key, this.core);
      const q = cell.querySelector('.qty');
      if (!q) return;
      this._num(q, n);
      const badge = cell.querySelector('.qty-badge'); if (badge) badge.textContent = n;
      cell.classList.toggle('is-diff', n !== base);
      cell.classList.toggle('is-none', !n);
      (cell.querySelector('.wall-open') || cell).setAttribute('aria-label', n + ' ' + this._nameOf(key) +
        (n !== base ? ', the core has ' + base : '') + ', show the card');
    },
    paintActions() {
      const share = document.getElementById('share-build-btn');
      if (share && motion.unsay) motion.unsay(share);
      const copy = document.getElementById('copy-consensus-btn');
      if (copy && !copy.disabled) {
        if (motion.unsay) motion.unsay(copy);
        copy.textContent = this._copyWord();
      }
    },
    // Until the list is full the button says how much of it there is.
    _copyWord() { const t = this.total(); return t < 60 ? 'Copy ' + (t === 1 ? 'this 1 card' : 'these ' + t + ' cards') : 'Copy your ' + t; },
    // What is on screen, to show afterwards which cards changed.
    _snapshot() {
      const out = {};
      Object.keys(this.list).forEach(k => { out[k] = this.list[k].n; });
      return out;
    },
    // The whole section again: cards you now hold come out of the folded rows.
    _repaint(before) {
      const page = this._page();
      const focus = document.activeElement && document.activeElement.dataset && document.activeElement.dataset.bdAct;
      page._buildKeep = true;
      page.renderConsensus();
      page._buildKeep = false;
      if (focus) { const b = document.querySelector('#build-section [data-bd-act="' + focus + '"]:not([hidden])') || document.getElementById('bd-go'); if (b && b.focus) b.focus({ preventScroll: true }); }
      document.querySelectorAll('#consensus-list .bd-row, #consensus-list [data-bd-cell]').forEach(el => {
        const k = el.dataset.bdCell || el.dataset.cardKey;
        if (this._n(k) !== (before[k] || 0)) motion.tint(el);
      });
    },
    _click(e) {
      const step = e.target.closest && e.target.closest('[data-bd-step]');
      if (step) {
        const box = step.closest('[data-bd-key]');
        if (box) this.step(box.dataset.bdKey, Number(step.dataset.bdStep), step);
        return;
      }
      const act = e.target.closest && e.target.closest('#build-section [data-bd-act]');
      if (!act || act.getAttribute('aria-disabled') === 'true') return;
      const what = act.dataset.bdAct;
      if (what === 'fill') this.runFill(false);
      else if (what === 'copy') { const c = document.getElementById('copy-consensus-btn'); if (c) c.click(); }
      else if (what === 'another') this.runFill(true);
      else if (what === 'reset') this.reset();
      else if (what === 'undo') this.undo();
    },
    listen() {
      if (this._bound || !document.addEventListener) return;
      this._bound = true;
      document.addEventListener('click', e => this._click(e));
      // Phone: the counter is the fixed foot, a raised card of its own. Wide: it stands in the list's column.
      if (window.matchMedia) { const wide = window.matchMedia('(min-width: 1024px)'), fit = () => { const b = document.getElementById('bd-bar'); if (b && this._page()._isEdit()) b.classList.toggle('card', !wide.matches); }; if (wide.addEventListener) wide.addEventListener('change', fit); }
      // The bar sticks under whatever of the scope bar is on screen.
      const size = () => {
        const f = document.getElementById('filters-bar');
        if (f && f.offsetHeight && document.documentElement.style) document.documentElement.style.setProperty('--bd-under', f.offsetHeight + 'px');
      };
      if (window.addEventListener) window.addEventListener('resize', size);
      size();
    },
  };
  /* @end */

  // ---------- Players page ----------
  const PEOPLE_URL = 'mdPeopleUrl', PEOPLE_SCROLL = 'mdPeopleScroll', PEOPLE_RETURN = 'mdPeopleReturn';
  const ssGet = k => { try { return sessionStorage.getItem(k); } catch (e) { return null; } };
  const ssSet = (k, v) => { try { if (v == null) sessionStorage.removeItem(k); else sessionStorage.setItem(k, v); } catch (e) { /* ignore */ } };
  const byId = id => document.getElementById(id);
  const peopleSearch = () => byId('players-search') || byId('filter-keyword');
  const narrowMatches = window.matchMedia('(max-width: 899px)'), phoneMatches = window.matchMedia('(max-width: 640px)');
  // Limitless writes UK; the flag for it is filed under GB.
  const flagOf = code => countryFlag(code === 'UK' ? 'GB' : code);
  const divisionName = d => d ? d.charAt(0).toUpperCase() + d.slice(1) : '';
  // Short event name for a phone row: the city, or Worlds.
  const eventCity = n => /^World Championship/.test(n || '') ? 'Worlds'
    : String(n || '—').replace(/^(Regional|International) Championship\s+/, '');
  // In a filter: "Stuttgart, 28 Nov". The words every event starts with say nothing there.
  const eventPick = t => eventCity(t.name || t.url) + (dayMonth(t.date) ? ', ' + dayMonth(t.date) : '');
  // The scope chip can already narrow the page to one event.
  const scopeEventId = () => MetaScope.state.tournamentIds.size === 1 ? String(Array.from(MetaScope.state.tournamentIds)[0]) : '';
  function setOption(select, value, label) {
    if (!select) return;
    if (value && ![...select.options].some(o => o.value === value)) {
      const o = document.createElement('option'); o.value = value; o.textContent = label || value; select.appendChild(o);
    }
    select.value = value || '';
    shortOption(select);
  }
  // Two selects share a line on a phone: the chosen deck stands without its count there, so no number is cut in half.
  function shortOption(select) {
    const half = window.matchMedia('(max-width: 640px)').matches;
    select.querySelectorAll('option[data-n]').forEach(o => { o.textContent = o.dataset.name + (half && o.selected ? '' : ' (' + o.dataset.n + ')'); });
  }

  // ---------- Follow: people kept on this device only ----------
  // A Masters player with a country is followed by name and country, the rule
  // that also folds finishes into one row. Everybody else, every Junior and
  // Senior among them, is followed as the one finish that was starred: nothing
  // ties a child's events together.
  const _STAR = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1.1 5.8-5.3-2.8-5.3 2.8 1.1-5.8-4.3-4.1 5.9-.8z"/></svg>';
  const personOf = p => {
    const n = p.name || '', c = String(p.country || '').toUpperCase(), d = p.division || '';
    return d === 'masters' && c ? { n, c, d } : { n, c, d, i: Number(p.id) };
  };
  MetaScope.follow = {
    KEY: 'mdFollow:v1', MAX: 30, STAR: _STAR,
    _ids: new Set(), _found: new Map(), _gen: 0,
    all() {
      try { const v = JSON.parse(localStorage.getItem(this.KEY)); return Array.isArray(v) ? v.filter(f => f && f.n).slice(0, this.MAX) : []; }
      catch (e) { return []; }
    },
    key(f) { return f.i ? '#' + f.i : f.n + '|' + f.c; },
    has(p) { const k = this.key(personOf(p)); return this.all().some(f => this.key(f) === k); },
    set(entry, on) {
      const k = this.key(entry), list = this.all().filter(f => this.key(f) !== k);
      if (on) { if (list.length >= this.MAX) return 'full'; list.push(entry); }
      try { localStorage.setItem(this.KEY, JSON.stringify(list)); } catch (e) { return 'blocked'; }
      document.dispatchEvent(new CustomEvent('md:follow'));
      return 'ok';
    },
    // The star, on a row or on the player page. What it follows travels on it.
    button(p, cls) {
      const e = personOf(p), on = this.has(p);
      return '<button type="button" class="' + (cls || 'follow-star') + '" data-follow="' + escapeHtml(JSON.stringify(e)) + '" aria-pressed="' + on +
        '" aria-label="Follow ' + escapeHtml(e.n) + '">' + _STAR + (cls === 'player-follow' ? '<span>' + (on ? 'Following' : 'Follow') + '</span>' : '') + '</button>';
    },
    press(btn) {
      let entry;
      try { entry = JSON.parse(btn.dataset.follow); } catch (e) { return; }
      const k = this.key(entry), on = !this.all().some(f => this.key(f) === k);
      const said = this.set(entry, on);
      if (said === 'ok') return;
      motion.refuse(btn);
      const why = said === 'full' ? 'You follow ' + this.MAX + ' already. Unfollow one first.'
        : 'This browser blocks storage, so a follow cannot be kept.';
      if (btn.classList.contains('player-follow')) motion.say(btn, said === 'full' ? 'List is full' : 'Cannot be kept', 2400);
      toast(why);
    },
    // Every star on the page says what the list says now.
    paintStars() {
      const have = new Set(this.all().map(f => this.key(f)));
      document.querySelectorAll('[data-follow]').forEach(b => {
        let on = false;
        try { on = have.has(this.key(JSON.parse(b.dataset.follow))); } catch (e) { /* not a star */ }
        b.setAttribute('aria-pressed', String(on));
        const word = b.querySelector('span');
        if (word && !b.classList.contains('is-said')) word.textContent = on ? 'Following' : 'Follow';
      });
    },
    // The latest finish of each one, and every id that is one of theirs.
    async load() {
      const list = this.all(), gen = ++this._gen, found = new Map(), ids = new Set();
      list.forEach(f => { if (f.i) ids.add(f.i); });
      let lost = null, next = 0;
      const one = async f => {
        const k = this.key(f);
        try {
          if (f.i) {
            const r = await api('/api/players/' + f.i, { timeoutMs: 45000 });
            // A re-read of the source can hand an id to somebody else.
            found.set(k, r && r.player && r.player.name === f.n ? r.player : null);
          } else {
            const groups = await api('/api/players?group=1&division=masters&country=' + encodeURIComponent(f.c) +
              '&name=' + encodeURIComponent(f.n), { timeoutMs: 45000 });
            const g = (groups || []).find(x => x.name === f.n && String(x.country || '').toUpperCase() === f.c);
            found.set(k, g ? g.rows[0] : null);
            if (g) g.rows.forEach(r => ids.add(r.id));
          }
        } catch (e) { if (e && e.httpStatus === 404) found.set(k, null); else lost = e; }
      };
      const work = async () => { while (next < list.length) await one(list[next++]); };
      await Promise.all([work(), work(), work(), work()]);
      if (gen !== this._gen) return;
      this._found = found;
      this._ids = ids;
      if (lost) MetaScope.loads.fail('people-follow', lost, { keep: true, retry: () => this.load().then(() => document.dispatchEvent(new CustomEvent('md:followed'))) });
      else MetaScope.loads.done('people-follow');
    },
    // A star before the name of anyone followed, wherever a match names them.
    mark(root) {
      if (!root) return;
      root.querySelectorAll('a[href^="/players/"]').forEach(a => {
        const on = this._ids.has(Number(a.getAttribute('href').split('/')[2]));
        a.classList.toggle('is-followed', on);
        if (on) a.title = 'You follow this name';
        else if (a.title === 'You follow this name') a.removeAttribute('title');
      });
    },
  };

  /* @part people */
  MetaScope.players = {
    state: { rows: [], sortKey: 'final_standing', sortDir: 'asc', sortNumeric: true, shown: 10, mode: 'standings' },
    f: { q: '', archetype: '', vs: '', country: '', tournament: '', round: '', outcome: '', lv: '' },
    // Which filters each half of the page keeps in its address.
    KEYS: { standings: ['q', 'archetype', 'country', 'tournament'], matches: ['q', 'archetype', 'vs', 'tournament', 'round', 'outcome', 'lv'] },
    // The list that stays, dimmed, until the other half has its rows.
    _old: null,
    FIRST: 10, PAGE: 25,   // ten rows, then 25 more at a time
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
      const st = this.state;
      const kept = MetaScope.views.start({ show: more => this._comeBack(more), more: () => this._more() });
      this._readAddress();
      const back = this._returning();
      this._skel = byId('people-state').innerHTML;

      const imgPromise = api('/api/archetype-images', { retry: false })
        .then(r => { this._archImages = r || {}; this._artIn(); })
        .catch(e => { console.error('deck pictures', e); });
      this._syncControls();
      this._paintMode();
      this._initHistory();
      this._initPeople(kept && kept.more);
      await initDivisionTabs(() => this._scopeChanged(), () => { this.populateFilters(); this.load(); this._loadFollowed(); });
      this._wire();
      MetaScope.matches._initMatches();
      await Promise.all([this.populateFilters(), this.load(), imgPromise]);
      this._writeUrl();
      MetaScope.views.land(kept ? undefined : back || null);
    },
    // The deck pictures came: every part that shows one draws again, each on its own, so one cannot hold back the others.
    _artIn() {
      [() => this._paintWinners(), () => this._paintFollowed(), () => { if (this.state.rows.length) this.renderTable(); }, () => MetaScope.matches.fillArt()]
        .forEach(f => { try { f(); } catch (e) { console.error('deck pictures', e); } });
    },
    // The address is the view: segment, filters, order and rows shown. What it does not hold is in _more().
    _readAddress() {
      const qs = new URLSearchParams(window.location.search), st = this.state;
      st.mode = location.pathname === '/matches' || qs.get('view') === 'matches' ? 'matches' : 'standings';
      Object.keys(this.f).forEach(k => { this.f[k] = qs.get(k) || ''; });
      // Older links said result=win, loss or tie.
      if (!this.f.outcome) this.f.outcome = { win: 'won', loss: 'lost', tie: 'tie' }[qs.get('result')] || '';
      st.sortKey = qs.get('sort') || 'final_standing';
      st.sortDir = qs.get('dir') === 'desc' ? 'desc' : 'asc';
      st.sortNumeric = st.sortKey === 'final_standing';
      st.shown = Math.max(this.FIRST, Math.min(1000, Number(qs.get('n')) || this.FIRST));
      MetaScope.matches._want = Math.max(MetaScope.matches.FIRST, Math.min(500, Number(qs.get('m')) || 0));
    },
    _more() { return { all: !!this._allChosen, each: !!this._eachChosen, sorted: !!this._sorted, earlier: !!this._earlier, open: [...this._openPeople] }; },
    _takeMore(m) {
      Object.assign(this, { _allChosen: m.all, _eachChosen: m.each, _sorted: m.sorted, _earlier: m.earlier, _openPeople: new Set(m.open) });
      ssSet(PEOPLE_ALL, m.all ? '1' : null);
      ssSet(PEOPLE_EACH, m.each ? '1' : null);
    },
    // Back or Forward to another view of this page.
    async _comeBack(more) {
      const mode = this.state.mode;
      clearTimeout(this._searchTimer);
      this._readAddress();
      if (more) this._takeMore(more);
      this._paintPer();
      this._syncControls();
      this._paintSort();
      this._writeUrl();
      await (this.state.mode !== mode ? this._switchView(mode) : this.load());
    },
    _initHistory() {
      document.addEventListener('md:mydeck', () => {
        this._paintDeckOptions();
        if (this.state.mode === 'matches') MetaScope.matches.render(); else this.renderTable();
      });
    },
    _listOf(mode) {
      if (mode === 'matches') return byId('players-matches');
      return byId('players-standings');
    },
    // The rows on screen stay, at 45%, until the other half's rows have landed.
    _switchView(from) {
      const before = this._old || this._listOf(from), next = this._listOf(this.state.mode);
      if (before === next) { this._old = null; MetaScope.ui.stale(next, false); }
      else if (!before.hidden) { this._old = before; MetaScope.ui.stale(before, true); }
      byId('people-count').textContent = '';
      byId('players-more').hidden = true;
      byId('players-all').hidden = true;
      byId('people-state').innerHTML = '';
      this._paintMode();
      return this.load();
    },
    _dropOld() {
      if (!this._old) return;
      MetaScope.ui.stale(this._old, false);
      this._old.hidden = true;
      this._old = null;
    },
    // "My deck" stands first when one is pinned.
    _paintDeckOptions() {
      const decks = this._decks, ui = MetaScope.ui, sel = byId('filter-archetype');
      if (!decks.length) return;
      const { known, unknown } = ui.splitKnown(decks);
      const opt = (d, label) => '<option value="' + escapeHtml(d.archetype) + '" data-name="' + escapeHtml(label) + '" data-n="' + ui.num(d.player_count) + '">' + escapeHtml(label) + ' (' + ui.num(d.player_count) + ')</option>';
      sel.onchange = () => shortOption(sel);
      const pin = ui.myDeck.get(), mine = pin && known.find(d => d.archetype === pin.archetype);
      sel.innerHTML = '<option value="">All decks</option>' +
        (mine ? '<option value="' + escapeHtml(mine.archetype) + '">My deck: ' + escapeHtml(ui.deckName(mine)) + '</option>' : '') +
        known.map(d => opt(d, ui.deckName(d))).join('') + (unknown ? opt(unknown, 'No list published') : '');
      setOption(sel, this.f.archetype);
    },
    // "#500" in the search asks for places from 500 on.
    _fromPlace() { const m = /^#\s*(\d+)$/.exec(this.f.q); return m ? Number(m[1]) : 0; },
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
        this.state.shown = this.FIRST;
        MetaScope.matches._want = MetaScope.matches.FIRST;
        // Loaded rows filter at once; the server is asked so anyone is reachable.
        if (this.state.mode === 'standings' && this.state.rows.length) this.renderTable();
        clearTimeout(this._searchTimer);
        this._searchTimer = setTimeout(() => { this._writeUrl(); this.load(); }, 250);
      });
      [['filter-archetype', 'archetype'], ['filter-country', 'country'], ['filter-tournament', 'tournament'],
       ['filter-round', 'round'], ['filter-result', 'outcome']].forEach(([id, key]) => {
        byId(id).addEventListener('change', e => { this.f[key] = e.target.value; this._refresh(); });
      });
      byId('players-more').addEventListener('click', () => {
        if (this.state.mode === 'matches') { MetaScope.matches.showMore(); return; }
        this.state.shown += this.PAGE;
        this.renderTable();
        this._writeUrl();
      });
      byId('players-all').addEventListener('click', () => {
        this.state.shown = this.SERVER_CAP;
        this.renderTable();
        this._writeUrl();
      });
      byId('players-sort').addEventListener('change', e => this._setSort(e.target.value, 'asc'));
      byId('players-sort-dir').addEventListener('click', e => { const b = e.target.closest('.seg-item'); if (b && b.dataset.dir !== this.state.sortDir) this._setSort(this.state.sortKey, b.dataset.dir); });
      // The three views of the page: Standings and Matches change in place, Top cut is its own page.
      document.querySelectorAll('#players-mode .tab[data-mode]').forEach(b => b.addEventListener('click', () => { if (b.dataset.mode !== this.state.mode) this.setMode(b.dataset.mode); }));
      this._paintSort();
      [narrowMatches, phoneMatches].forEach(q => q.addEventListener('change', () => { if (this.state.mode === 'matches') { MetaScope.matches.render(); MetaScope.matches.paintPick(); MetaScope.matches.paintNotice(); } }));
      window.addEventListener('pagehide', () => {
        ssSet(PEOPLE_SCROLL, JSON.stringify({ url: location.pathname + location.search, y: Math.round(window.scrollY) }));
      });
    },
    _setSort(key, dir) {
      Object.assign(this.state, { sortKey: key, sortDir: dir, sortNumeric: key === 'final_standing' });
      this._sorted = true;
      this._paintSort();
      this._writeUrl();
      // The opening view has no rows to sort: the table is asked for.
      if (byId('players-standings').hidden) this.load(); else this.renderTable();
    },
    _paintSort() {
      const { sortKey, sortDir } = this.state;
      byId('players-sort').value = sortKey;
      document.querySelectorAll('#players-sort-dir .seg-item').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.dir === sortDir)));
    },
    _syncControls() {
      const f = this.f;
      peopleSearch().value = f.q;
      setOption(byId('filter-archetype'), f.archetype);
      MetaScope.matches.paintAgainst();
      setOption(byId('filter-country'), f.country);
      setOption(byId('filter-tournament'), f.tournament);
      setOption(byId('filter-round'), f.round, 'Round ' + f.round);
      setOption(byId('filter-result'), f.outcome, { won: 'Won', lost: 'Lost', tie: 'Tie' }[f.outcome]);
    },
    // A single event chosen in the scope control also fills the tournament box,
    // unless a link asked for a particular tournament.
    _paintScopeLock() {
      const sel = byId('filter-tournament');
      const one = this.f.tournament ? '' : scopeEventId();
      sel.disabled = !!one;
      byId('tournament-hint').hidden = !one;
      const t = one && this._tournaments.find(x => String(x.id) === one);
      setOption(sel, one || this.f.tournament, t && eventPick(t));
    },
    _paintMode() {
      const matches = this.state.mode === 'matches';
      document.querySelectorAll('#players-mode .tab[data-mode]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.mode === this.state.mode)));
      byId('people').dataset.mode = this.state.mode;
      byId('people-title').textContent = matches ? 'Matches' : 'Players';
      byId('people-sub').textContent = matches ? 'Every match, by deck, player or round.'
        : 'Winners and standings of every event.';
      const s = peopleSearch();
      s.placeholder = matches ? 'Player or deck' : 'Player name';
      s.setAttribute('aria-label', s.placeholder);
      document.querySelectorAll('.topnav .navlink').forEach(a => {
        const href = a.getAttribute('href');
        if (href === '/players' || href === '/matches') a.classList.toggle('active', href === (matches ? '/matches' : '/players'));
      });
      const show = (el, on) => { if (el !== this._old) el.hidden = !on; };
      // While the other half's rows still stand, this half's stay out of sight.
      show(byId('players-matches'), matches && !this._old);
      if (matches) show(byId('players-standings'), false);
      else byId('matches-notice').hidden = true;
    },
    setMode(mode) {
      MetaScope.views.step(() => {
        const from = this.state.mode;
        this.state.mode = mode;
        this._writeUrl();
        this._switchView(from);
      });
    },
    _writeUrl() {
      const url = new URL(window.location.href);
      const st = this.state, matches = st.mode === 'matches';
      url.pathname = matches ? '/matches' : '/players';
      const set = (k, v) => { if (v) url.searchParams.set(k, v); else url.searchParams.delete(k); };
      Object.keys(this.f).forEach(k => set(k, this.KEYS[st.mode].includes(k) ? this.f[k] : ''));
      set('view', '');
      set('result', '');
      set('sort', matches || st.sortKey === 'final_standing' ? '' : st.sortKey);
      set('dir', !matches && st.sortDir === 'desc' ? 'desc' : '');
      set('n', !matches && st.shown > this.FIRST ? String(st.shown) : '');
      set('m', matches && MetaScope.matches._want > MetaScope.matches.FIRST ? String(MetaScope.matches._want) : '');
      history.replaceState(history.state, '', url);
      ssSet(PEOPLE_URL, url.pathname + url.search);
    },
    // A filter was tapped: other rows, so a step of its own.
    _refresh() {
      const change = () => {
        this.state.shown = this.FIRST;
        MetaScope.matches._want = MetaScope.matches.FIRST;
        this._writeUrl();
        this.load();
      };
      // In the Filters sheet a pick applies at once and is no step of its own: Back closes the sheet.
      if (MetaScope.sheet._open) change(); else MetaScope.views.step(change);
    },
    _scopeChanged() {
      this.state.shown = this.FIRST;
      MetaScope.matches._want = MetaScope.matches.FIRST;
      this.populateFilters();
      this.load();
      this._loadFollowed();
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
      const division = getDivision(), signal = batch('people-filters');
      const [decksR, toursR, countriesR] = await Promise.allSettled([
        api('/api/decks?division=' + encodeURIComponent(division), { signal }),
        this._loadEvents(),
        api('/api/players/countries?division=' + encodeURIComponent(division), { signal }),
      ]);
      if (division !== getDivision() || signal.aborted) return;
      const f = this.f, ui = MetaScope.ui;
      // The filters are helpers: they come back quietly, the list stays.
      const lost = [decksR, toursR, countriesR].find(r => r.status === 'rejected');
      if (lost) MetaScope.loads.fail('people-filters', lost.reason, { keep: true, retry: () => this.populateFilters() });
      else MetaScope.loads.done('people-filters');
      if (toursR.status === 'rejected') this._eventsLost = true;
      // Never the names and counts of another division.
      if (decksR.status === 'rejected') byId('filter-archetype').length = 1;
      if (countriesR.status === 'rejected') byId('filter-country').length = 1;

      if (decksR.status === 'fulfilled') {
        const decks = decksR.value || [];
        this._decks = decks;
        this._paintDeckOptions();
        // The count line and the total name the deck: paint them once it is known.
        if (f.archetype && this.state.mode === 'standings' && this.state.rows.length) this.renderTable();
        if (this.state.mode === 'matches' && !this._old) MetaScope.matches.paintTop();
      }
      if (toursR.status === 'fulfilled') {
        // The list was asked for without knowing which events have no lists yet.
        if (this._eventsLost && this.state.mode === 'matches') { this._eventsLost = false; this.load(); }
        byId('filter-tournament').innerHTML = '<option value="">All events</option>' +
          this._tournaments.map(t => '<option value="' + t.id + '">' + escapeHtml(eventPick(t)) + '</option>').join('');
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
    async load(retry) {
      this._paintScopeLock();
      this._paintPeople();
      if (this.state.mode === 'matches') return MetaScope.matches.load(retry);
      if (this._bare()) this._loadWinners(retry); else this._leaveWinners();
      const gen = ++this._loadGen;
      const params = new URLSearchParams();
      const division = getDivision();
      const { q, archetype, country, tournament } = this.f;
      params.set('division', division);
      const fromPlace = this._fromPlace();
      // `from` is asked of the server; rows are filtered here as well.
      if (fromPlace) params.set('from', fromPlace);
      else if (q) params.set('name', q);
      if (archetype) params.set('archetype', archetype);
      if (country) params.set('country', country);
      if (tournament) params.set('tournament', tournament);
      const grouped = this._perPerson();
      if (grouped) params.set('group', '1');
      const state = byId('people-state'), wrap = byId('players-standings');
      const loads = MetaScope.loads, signal = batch('people');
      if (!retry) {
        loads.forget('people');
        if (!this.state.rows.length) { if (!this._old) state.innerHTML = this._skel; }
        else MetaScope.ui.stale([wrap, '#people-count'], true);
      }
      loads.start('people');
      try {
        const rows = await api('/api/players?' + params.toString(), { timeoutMs: 45000, signal });
        if (gen !== this._loadGen || division !== getDivision() || this.state.mode !== 'standings') return;
        loads.done('people');
        // Grouped, the answer is whole names: no count of finishes is cut short.
        this.state.rows = grouped ? [].concat(...(rows || []).map(g => g.rows)) : rows || [];
        this._grouped = grouped;
        this._total = null;
        const narrowed = !!(q || archetype || country || tournament || scopeEventId());
        this._markPartial(this.state.rows, !!(q || archetype || country));
        state.innerHTML = '';
        this._dropOld();
        wrap.hidden = false;
        this.renderTable();
        MetaScope.ui.land([wrap, '#people-count']);
        if (q && !fromPlace && !this.state.rows.length) this._lookElsewhere(params, signal, gen);
        // How many players the 1,000 rows were taken from. Never quoted under filters.
        if (!narrowed && this.state.rows.length >= this.SERVER_CAP) {
          api('/api/division-counts', { signal }).then(c => {
            if (gen !== this._loadGen || !c) return;
            this._total = division === 'all'
              ? (c.all || (c.masters || 0) + (c.seniors || 0) + (c.juniors || 0)) : c[division];
            this.renderTable();
          }).catch(() => {});
        }
      } catch (e) {
        // Dropped because the other half was asked for: not a failure.
        if (gen !== this._loadGen || this.state.mode !== 'standings') return;
        this.state.rows = [];
        this._dropOld();
        wrap.hidden = true;
        byId('people-count').textContent = '';
        byId('players-more').hidden = true;
        byId('players-all').hidden = true;
        MetaScope.ui.stale([wrap, '#people-count'], false);
        loads.fail('people', e, { what: 'the standings for ' + _scopeWord(), hosts: [state], retry: () => this.load(true) });
      }
    },
    // Nobody by that name in this division: the same question to all of them,
    // so the name is one tap away when the scope stands on another division.
    async _lookElsewhere(params, signal, gen) {
      const here = getDivision(), host = document.querySelector('#players-rows [data-elsewhere]');
      if (here === 'all' || !host) return;
      const p = new URLSearchParams(params);
      p.set('division', 'all'); p.set('group', '1');
      let groups = [];
      try { groups = await api('/api/players?' + p.toString(), { timeoutMs: 20000, signal }) || []; } catch (e) { return; }
      if (gen !== this._loadGen || !host.isConnected) return;
      const names = {};
      groups.forEach(g => new Set((g.rows || []).map(r => r.division)).forEach(d => { names[d] = (names[d] || 0) + 1; }));   // people, as the rows count them
      host.innerHTML = ['masters', 'seniors', 'juniors'].filter(d => d !== here && names[d]).map(d =>
        '<button type="button" class="btn btn-secondary btn-lg" data-does="go" data-go="' + d + '">' + MetaScope.ui.num(names[d]) + ' in ' + divisionName(d) + '</button>').join('');
      host.querySelectorAll('[data-go]').forEach(b => b.addEventListener('click', () => {
        document.querySelector('#division-bar [data-division="' + b.dataset.go + '"]').click();
      }));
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
    // The deck's art of a finish: its own card when the row has one, else the deck's.
    _art(p) {
      return p.card_hint ? deckArt(p.card_hint, p.card_image_url) : artOfDeck(this._archImages, p.deck_archetype);
    },
    renderTable() { return this._renderTable(); },
    // "Show 25 more" and "Show all", two halves under the last row.
    _paintWays(total, shown) {
      const more = byId('players-more'), all = byId('players-all'), left = total - shown;
      more.hidden = left <= 0;
      more.textContent = 'Show ' + Math.min(this.PAGE, Math.max(left, 0)) + ' more';
      all.hidden = left <= this.PAGE;
      all.textContent = 'Show all ' + MetaScope.ui.num(total);
      byId('people-ways').classList.toggle('acts--2', !all.hidden);
    },
    _renderTable() {
      if (this.state.mode !== 'standings') return;
      const host = byId('players-rows');
      const q = this.f.q.toLowerCase(), from = this._fromPlace();
      const matching = from ? this.state.rows.filter(p => p.final_standing >= from)
        : q ? this.state.rows.filter(p => MetaScope.ui.matchesWords(p.name, q))
        : this.state.rows;
      const all = this._sortPlayers(matching, this.state.sortKey, this.state.sortDir);
      if (this._perPerson() && this._grouped && all.length) { this._renderPeople(all); return; }
      const sorted = all.slice(0, this.state.shown);
      const ui = MetaScope.ui, head = byId('people-h'), count = byId('people-count');
      this._paintWays(all.length, sorted.length);
      if (!sorted.length) {
        count.textContent = '';
        const past = from && this.state.rows.length >= this.SERVER_CAP;
        const line = past ? 'Place ' + ui.place(from) + ' is past the first ' + ui.num(this.SERVER_CAP)
          : q && getDivision() !== 'all' ? 'No ' + escapeHtml(this.f.q) + ' in ' + divisionName(getDivision()) : 'No players match';
        head.textContent = 'No players match';
        host.innerHTML = '<li class="empty-row"><div class="empty" data-object="empty:players"><span class="feat-icon"><svg data-icon viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M16.5 16.5 21 21"/></svg></span>' +
          '<div class="empty-content"><h3 class="empty-title">' + line + '</h3>' + (past ? '<p class="empty-desc">Pick an event to reach it.</p>' : '') + '</div>' +
          '<footer class="empty-foot">' + (this._narrowed() ? '<button type="button" class="btn btn-primary btn-lg" data-does="commit" data-clear>Clear filters</button>' : '') + '<span class="empty-acts" data-elsewhere></span></footer></div></li>';
        const c = host.querySelector('[data-clear]');
        if (c) c.addEventListener('click', () => this.clearFilters());
        return;
      }
      const capped = this.state.rows.length >= this.SERVER_CAP;
      const narrowed = this._narrowed() || !!from;
      const n = !narrowed && this._total ? this._total : all.length;
      // The heading is short; what is counted, and how to reach everyone, stands behind the one i.
      head.textContent = narrowed ? (all.length === 1 ? '1 player found' : ui.num(all.length) + (capped ? '+' : '') + ' players found') : 'Standings';
      count.textContent = '';
      const byEvent = this._byEvent();
      this._why((narrowed ? ui.num(all.length) + (all.length === 1 ? ' finish matches' : ' finishes match') + '.'
          : 'All ' + ui.num(n) + ' players of ' + _scopeWord() + '.') +
        (byEvent ? ' Newest event first, best place first.' : '') +
        (from ? ' From ' + ui.place(from) + ' on.' : '') +
        (capped ? ' The best ' + ui.num(this.SERVER_CAP) + ' places are listed: search by name, or pick one event in Filters, to reach everyone.' : '') +
        ' An event without final places stands last.');
      // Best place first: an event's places stand together under its name, newest event first, so the rows read 1st, 2nd, 3rd.
      let rows = sorted, html;
      if (byEvent) {
        const late = r => this._partial[r.tournament_id] ? 1 : 0, key = r => r.tournament_id + '|' + (r.division || '');
        rows = all.slice().sort((a, b) => late(a) - late(b) || String(b.tournament_date).localeCompare(String(a.tournament_date)) || b.tournament_id - a.tournament_id ||
          String(a.division).localeCompare(String(b.division))).slice(0, this.state.shown);   // the sort is stable: places keep their order
        const many = new Set(all.map(key)).size > 1;
        let last = '';
        html = rows.map(p => {
          const k = key(p), h = many && k !== last ? '<li class="p5-group"><h3 class="t-strong">' + escapeHtml(eventCity(p.tournament_name) + ' \u00b7 ' + dayMonth(p.tournament_date)) +
            (getDivision() === 'all' && p.division ? ' \u00b7 ' + escapeHtml(divisionName(p.division)) : '') + (this._partial[p.tournament_id] ? ' \u00b7 no final places yet' : '') + '</h3></li>' : '';
          last = k;
          return h + this._rowHtml(p);
        }).join('');
      } else html = rows.map(p => this._rowHtml(p)).join('');
      this._paintRows(html);
    },
    // Places are grouped by event while the order is the one the page opens with.
    _byEvent() { return this.state.sortKey === 'final_standing' && this.state.sortDir === 'asc' && !this._fromPlace(); },
    _why(text) { byId('people-why-text').textContent = text; },
    // A finish: the deck's art, the name, the place. It opens in place: six facts, then Open player, Open deck and Follow as three tiles.
    _rowHtml(p) {
      const ui = MetaScope.ui, allDivisions = getDivision() === 'all';
      const code = (p.country || '').toUpperCase();
      const partial = !!this._partial[p.tournament_id];
      const unknown = ui.isUnknown(p.deck_archetype), deck = unknown ? 'No list' : p.deck_archetype;
      const place = p.final_standing == null ? '\u2014' : ordinal(p.final_standing);
      const open = this._openRows.has(String(p.id));
      // The row names the deck; the event stands in the group's name and in the opened row.
      const sub = deck + (!this._byEvent() ? ' \u00b7 ' + eventCity(p.tournament_name) : '') + (allDivisions && !this._byEvent() && p.division ? ' \u00b7 ' + divisionName(p.division) : '');
      return '<li><details class="row-m" data-id="' + p.id + '" data-object="player:' + p.id + '"' + (unknown ? ' data-type="colorless"' : ' data-art-colour="' + escapeHtml(p.deck_archetype) + '"') +
        ' data-deck-t="' + p.tournament_id + '" data-deck-division="' + escapeHtml(p.division || '') + '"' + (open ? ' open' : '') + '>' +
        '<summary class="item" data-does="fold" aria-label="' + escapeHtml(place + ', ' + p.name + ', ' + sub) + '"><span class="item-media art">' + this._art(p) + '</span>' +
        '<span class="item-content"><span class="item-title">' + escapeHtml(p.name) + '</span><span class="item-desc">' + escapeHtml(sub) + '</span></span>' +
        '<span class="item-actions"><span class="row-num">' + place + '</span>' + _ROW_CHEV + '</span></summary>' +
        '<div class="row-more">' + factRows([
          ['Record', formatRecord(p)],
          ['Finish', p.final_standing == null ? 'No place' : place + (partial ? ', so far' : '')],
          ['Deck', escapeHtml(deck)],
          ['Event', escapeHtml(eventCity(p.tournament_name) + ', ' + dayMonth(p.tournament_date)) + (partial ? ' (partial results)' : '')],
          ['Country', code ? flagOf(code) + ' ' + escapeHtml(code) : '\u2014'],
          ['Division', escapeHtml(divisionName(p.division))],
        ]) +
        '<div class="act-tiles">' +
          '<a class="act-tile player-link" data-does="go" href="/players/' + encodeURIComponent(p.id) + '">' + _IC.person + '<span data-label>Open player</span></a>' +
          '<a class="act-tile" data-does="go" href="' + escapeHtml(unknown ? '/decks/Unknown' : MetaScope.deck.url(p.deck_archetype, { t: p.tournament_id, division: p.division })) + '">' + _IC.deck + '<span data-label>Open deck</span></a>' +
          followTile(p) +
        '</div></div></details></li>';
    },
    _paintRows(html) {
      const host = byId('players-rows');
      host.innerHTML = html;
      fadeInImages(host);
    },
    _narrowed() { return this.KEYS[this.state.mode].some(k => k !== 'lv' && this.f[k]); },
    clearFilters() {
      Object.keys(this.f).forEach(k => { this.f[k] = ''; });
      this._syncControls();
      this._paintScopeLock();
      this._refresh();
    }
  };
  /* @end */

  /* @part player */
  // ---------- Player detail ----------
  MetaScope.playerDetail = {
    _cards: [],
    _view: 'gallery',
    _playerName: '',
    _deckName: '',

    // Build TCG Live import text from a cards array.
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

    // ----- this list against its deck's core -----
    // _core: undefined before asking, null while unknown or when there is none.
    _core: undefined, _coreWait: true, _coreWho: '',
    async _initCore() {
      if (this._core !== undefined) return;
      this._core = null;
      const deck = this._deckName;
      if (!deck || MetaScope.ui.isUnknown(deck)) { this._coreWait = false; this._paintCore(); return; }
      const ask = async () => {
        const id = document.getElementById('player-id-data').value;
        try {
          const me = await api('/api/players/' + id, { timeoutMs: 45000 }); // the answer the page already has
          const division = me.player.division;
          if (!this._event) { this._event = me.player; this._sameFor(); }
          const r = await api('/api/decks/' + encodeURIComponent(deck) + '/core?division=' + encodeURIComponent(division), { timeoutMs: 45000 });
          const st = MetaScope.state || {};
          this._coreWho = divisionName(division) + ', ' + (st.tournamentIds && st.tournamentIds.size ? 'your events' : st.last6w ? 'last 6 weeks' : 'Current Meta');
          const list = (r.consensus || []).map(c => Object.assign({}, c, { quantity: Number(c.quantity) || 0 })).filter(c => c.quantity > 0);
          this._core = list.length ? list : null;
          this._coreWait = false;
          MetaScope.loads.done('player-core');
          this._paintCore();
        } catch (e) {
          MetaScope.loads.fail('player-core', e, { keep: true, retry: ask }); // a helper: it heals unseen
        }
      };
      ask();
    },
    _paintCore() { if ((this._cards || []).length) this._renderDecklist(); },
    _keyOf(c) { return c.card_name + '|' + (c.card_type || 'Other'); },
    // How many copies each card has above or below the core, and what is left out.
    _marks() {
      const own = {}, base = {}, diff = {};
      if (!this._core) return null;
      (this._cards || []).forEach(c => { own[this._keyOf(c)] = (own[this._keyOf(c)] || 0) + Number(c.quantity || 0); });
      this._core.forEach(c => { base[this._keyOf(c)] = c.quantity; });
      let more = 0, fewer = 0;
      Object.keys(Object.assign({}, own, base)).forEach(k => {
        const d = (own[k] || 0) - (base[k] || 0);
        diff[k] = d;
        if (d > 0) more += d; else fewer -= d;
      });
      return { diff, more, fewer, missing: this._core.filter(c => !own[this._keyOf(c)]),
        core: this._core.reduce((s, c) => s + c.quantity, 0) };
    },
    _coreSay(m) {
      const has = m.core - m.fewer;
      return 'Has ' + (m.fewer ? has + ' of ' : 'all ') + m.core + ' core cards and ' + (m.more || 'none') + ' of its own';
    },
    _sameFor() {
      const box = document.getElementById('player-same');
      if (!box || !this._event || !this._cards.length || !MetaScope.sameList) return;
      const core = {};
      (this._core || []).forEach(c => { core[this._keyOf(c)] = c.quantity; });
      MetaScope.sameList.mount(box, { deck: this._deckName, event: this._event.tournament_id, eventName: this._event.tournament_name,
        playerId: this._event.id, cards: this._cards, rare: core });
    },

    // The list as plain rows, by a tap on "List view": count, name, set and number. One number a row.
    _renderList(host) {
      const groups = { 'Pokemon': [], 'Trainer': [], 'Energy': [], 'Other': [] };
      (this._cards || []).forEach(c => { (groups[c.card_type] || groups['Other']).push(c); });
      const m = this._marks();
      if (m && m.missing.length) groups.Out = m.missing.map(c => Object.assign({}, c, { quantity: 0 }));
      const row = c => {
        const df = m ? m.diff[this._keyOf(c)] || 0 : 0;
        const set = [c.set_code, c.card_number].filter(Boolean).join(' ');
        const diff = df ? Math.abs(df) + (df > 0 ? ' more than most lists' : ' fewer than most lists') : '';
        return '<div class="item row-m card-hoverable" data-does="over"' + this._cardAttrs(c) + '><span class="item-content"><span class="item-title">' + escapeHtml(c.card_name) + '</span>' +
          '<span class="item-desc">' + escapeHtml([set, diff].filter(Boolean).join(' \u00b7 ')) + '</span></span>' +
          '<span class="item-actions"><span class="row-num">' + c.quantity + '</span>' + _ROW_GO + '</span></div>';
      };
      host.innerHTML = ['Pokemon', 'Trainer', 'Energy', 'Other', 'Out'].filter(type => groups[type] && groups[type].length).map(type => {
        const label = type === 'Pokemon' ? 'Pok\u00e9mon' : type === 'Out' ? 'Not in this list' : type;
        const total = type === 'Out' ? groups[type].length : groups[type].reduce((s, c) => s + (c.quantity || 0), 0);
        return '<h3 class="t-strong p5-list-h">' + label + ', ' + total + '</h3><div class="item-group rows rows--flat">' + groups[type].map(row).join('') + '</div>';
      }).join('');
      if (MetaScope.deckDetail && MetaScope.deckDetail._cardHover) MetaScope.deckDetail._cardHover.attach(host);
    },
    _cardAttrs(c) {
      return c.card_name ? ' data-card-name="' + escapeHtml(c.card_name) + '"' + (c.card_number ? ' data-card-number="' + escapeHtml(c.card_number) + '"' : '') +
        (c.set_code ? ' data-card-set="' + escapeHtml(c.set_code) + '"' : '') : '';
    },
    // The wall (controls.css): whole cards, four across on the phone, the count in its badge inside the picture, also for 1.
    _renderGallery(host) {
      const groups = { 'Pokemon': [], 'Trainer': [], 'Energy': [], 'Other': [] };
      (this._cards || []).forEach(c => { (groups[c.card_type] || groups['Other']).push(c); });
      host.innerHTML = '<ul class="wall">' + [['Pok\u00e9mon', 'Pokemon'], ['Trainer', 'Trainer'], ['Energy', 'Energy'], ['Other', 'Other']].map(([label, key]) => {
        const cards = groups[key];
        if (!cards || !cards.length) return '';
        const total = cards.reduce((s, c) => s + (c.quantity || 0), 0);
        return '<li class="wall-h t-strong">' + label + ', ' + total + '</li>' + cards.map(c =>
          '<li class="wall-card card-hoverable" data-object="card:' + escapeHtml(c.card_name || '') + '"' + this._cardAttrs(c) + ' data-n="' + c.quantity + '" aria-label="' + c.quantity + ' ' + escapeHtml(c.card_name || '') + '">' +
          '<span class="qty-badge" aria-hidden="true">' + c.quantity + '</span><span class="name">' + escapeHtml(c.card_name || '') + '</span></li>').join('');
      }).join('') + '</ul>';
      const art = MetaScope.art;
      if (art) host.querySelectorAll('.wall-card[data-card-name]').forEach(el => {
        el.insertBefore(art.card({ hint: { card_name: el.dataset.cardName, card_set: el.dataset.cardSet || null, card_number: el.dataset.cardNumber || null },
          name: el.dataset.cardName, w: 76, stack: Number(el.dataset.n) }), el.firstChild);
      });
      if (MetaScope.deckDetail && MetaScope.deckDetail._cardHover) MetaScope.deckDetail._cardHover.attach(host);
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
      if (btn && btn.classList.contains('is-said')) return; // still saving
      motion.say(btn, 'Saving', 0);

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
      const marks = this._marks(), KEY_H = marks ? 24 * SCALE : 0;
      let totalH = PAD + KEY_H;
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

      let y = PAD + KEY_H;
      if (marks) {
        ctx.fillStyle = '#111827';
        ctx.font = (12 * SCALE) + 'px sans-serif';
        ctx.fillText(this._coreSay(marks) + '. +1 more than the core, \u22121 fewer', PAD, PAD + 12 * SCALE);
      }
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
          if (marks && MetaScope.deckDetail) MetaScope.deckDetail._paintDiffMark(ctx, marks.diff[this._keyOf(c)] || 0, x, cy, TW, TH, SCALE);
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
        motion.unsay && motion.unsay(btn);
        toast('Could not export the image. A card image blocked cross-origin access. Try again.', 'error');
        return;
      }

      const link = document.createElement('a');
      link.href     = dataUrl;
      link.download = filename;
      link.click();

      motion.say(btn, 'Saved');
    },

    async init() {
      await initDivisionTabs();
      this._initPeople();
      const loaded = this.load();   // controls are wired while it loads
      this._initRun();
      this._initDecklistCard();
      // Return to the list the way it was left: filters, view and scroll.
      const back = document.querySelector('#player-page .back-link');
      const last = ssGet(PEOPLE_URL);
      if (back && last) {
        back.setAttribute('href', last);
        if (/^\/matches|view=matches/.test(last)) back.querySelector('[data-text]').textContent = 'All matches';
        back.addEventListener('click', () => ssSet(PEOPLE_RETURN, '1'));
      }
      await loaded;
    },

    // Copy, Save image and the Cards or List view switch of the list.
    _initDecklistCard() {
      const copyBtn = byId('copy-decklist-btn');
      copyBtn.addEventListener('click', async () => {
        if (!this._cards.length) return;
        const text = this._toPtcgLiveText(this._cards);
        MetaScope.copyList(text, this._cards.reduce((s, c) => s + (c.quantity || 0), 0), copyBtn);
      });
      byId('download-gallery-btn').addEventListener('click', () => this._downloadGallery());
      byId('decklist-view-toggle').addEventListener('click', e => {
        const b = e.target.closest('.seg-item');
        if (!b || b.getAttribute('aria-pressed') === 'true') return;
        this._view = b.dataset.mode;
        byId('decklist-view-toggle').querySelectorAll('.seg-item').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
        motion.size(byId('player-decklist'), () => this._renderDecklist());
      });
    },

    _renderDecklist() {
      const host = byId('player-decklist');
      host.classList.toggle('is-list', this._view === 'list');
      if (this._view === 'list') this._renderList(host);
      else this._renderGallery(host);
      this._paintListHead();
      this._initCore();
    },
    // player.list: how the 60 stand to the cards most lists share. One Label line says which lists.
    _paintListHead() {
      const m = this._marks(), h = byId('list-h'), line = byId('list-line');
      const has = m ? m.core - m.fewer : 0;
      h.textContent = !m ? 'The 60 cards' : m.fewer ? 'Has ' + has + ' of ' + m.core + ' cards most share' : 'Has all ' + m.core + ' cards most lists share';
      line.hidden = !m;
      if (m) line.textContent = (m.more ? m.more + ' of its own. ' : '') + 'Compared with ' + this._deckName + ', ' + this._coreWho + '.';
    },

    // Rounds as rows: the opponent's deck art, the name, the result. Five, then all. A row opens in place.
    _rounds: [], _usual: null, _allRounds: false, _openRounds: new Set(),
    _paintRounds(rounds) {
      if (rounds) this._rounds = rounds;
      const list = this._rounds, host = byId('rounds-list'), more = byId('rounds-more'), ui = MetaScope.ui;
      if (!list.length) {
        host.innerHTML = '<li class="empty-row"><div class="empty" data-object="empty:rounds"><div class="empty-content"><h3 class="empty-title">No rounds on file</h3></div></div></li>';
        more.hidden = true;
        return;
      }
      // Desktop: every round, in two columns read downwards. Phone: five, then all.
      const wide = window.matchMedia('(min-width: 1024px)').matches;
      const shown = this._allRounds || wide ? list : list.slice(0, 5);
      host.style.setProperty('--half', String(Math.ceil(shown.length / 2)));
      const arts = this._runArt || {};
      host.innerHTML = shown.map(r => {
        const res = r.result === 'win' || r.result === 'loss' || r.result === 'tie' ? r.result : 'none';
        const word = { win: 'Win', loss: 'Loss', tie: 'Tie', none: 'No result' }[res];
        const unknown = ui.isUnknown(r.opponent_deck), deck = unknown ? 'No list' : r.opponent_deck;
        const u = (this._usual || {})[r.round_number];
        return '<li><details class="row-m" data-round="' + r.round_number + '" data-object="match:' + r.round_number + '"' + (unknown ? ' data-type="colorless"' : ' data-art-colour="' + escapeHtml(r.opponent_deck) + '"') +
          (this._openRounds.has(String(r.round_number)) ? ' open' : '') + '>' +
          '<summary class="item" data-does="fold"><span class="item-media art">' + (unknown ? '' : artOfDeck(arts, r.opponent_deck)) + '</span>' +
          '<span class="item-content"><span class="item-title">' + escapeHtml(r.opponent_name || 'No opponent') + '</span>' +
          '<span class="item-desc">' + escapeHtml('Round ' + r.round_number + ' \u00b7 ' + deck) + '</span></span>' +
          '<span class="item-actions"><span class="row-num' + (res === 'win' ? ' t-win' : res === 'loss' ? ' t-lose' : '') + '">' + word + '</span>' + _ROW_CHEV + '</span></summary>' +
          '<div class="row-more">' + factRows([
            ['Table', r.table_number != null ? r.table_number : '\u2014'],
            r.day === 1 || r.day === 2 ? ['Day', r.day === 2 ? 'Day 2 and top cut' : 'Day 1'] : null,
            ['Usual win rate', u ? u.text : '\u2014'],
            u && u.upset ? ['Against the odds', 'Yes'] : null,
          ]) +
          '<div class="acts acts--2">' +
            (r.opponent_id ? '<a class="btn btn-secondary btn-lg" data-does="go" href="/players/' + r.opponent_id + '"><span data-text>Open player</span></a>' : '') +
            '<a class="btn btn-secondary btn-lg" data-does="go" href="' + escapeHtml(unknown ? '/decks/Unknown' : MetaScope.deck.url(r.opponent_deck)) + '"><span data-text>Open deck</span></a>' +
          '</div></div></details></li>';
      }).join('');
      more.hidden = this._allRounds || wide || list.length <= 5;
      more.querySelector('[data-text]').textContent = 'See all ' + list.length + ' rounds';
      fadeInImages(host);
      this._markFollowed();
    },

    // How often this deck beats each opponent's deck, all players counted, and whether the round
    // went the other way. Under 100 games it says nothing.
    async _paintUsual(p) {
      const key = byId('rounds-key'), ui = MetaScope.ui, deck = p.deck_archetype;
      const plain = () => { this._usual = null; key.hidden = true; };
      if (ui.isUnknown(deck) || !this._rounds.some(r => !ui.isUnknown(r.opponent_deck))) { plain(); return; }
      try {
        const got = await api('/api/decks/' + encodeURIComponent(deck) + '/usual?division=' + encodeURIComponent(p.division), { timeoutMs: 45000 });
        let upsets = 0, said = 0;
        const map = {};
        this._rounds.forEach(r => {
          const name = ui.isUnknown(r.opponent_deck) ? '' : r.opponent_deck, u = (got.usual || {})[name], mirror = name && name === deck;
          if (mirror || !u || u[1] < ui.THIN_GAMES) { map[r.round_number] = { text: mirror ? 'Mirror' : name ? 'Few games' : '\u2014' }; return; }
          const side = ui.bucket(u[0]);
          const upset = (side === 'favorable' && r.result === 'loss') || (side === 'unfavorable' && r.result === 'win');
          said += 1; upsets += upset;
          map[r.round_number] = { text: Number(u[0]).toFixed(0) + '% in ' + ui.num(u[1]) + ' games', upset };
        });
        if (!said) { plain(); return; }
        this._usual = map;
        key.hidden = false;
        key.textContent = upsets === 1 ? '1 result went against the usual odds' : upsets ? upsets + ' results went against the usual odds' : 'No surprise results';
        byId('numbers-usual').textContent = 'How often ' + deck + ' beats that deck, ' + divisionName(p.division) + ', from 100 games on.';
        this._paintRounds();
      } catch (e) { plain(); } // a helper: the results stand without it
    },

    // The day in one picture: one square per round with the opponent's deck art, nine a line.
    // A press on a square opens that round in the rows below.
    _run: null,
    _runArt: null,
    _initRun() {
      byId('run-strip').addEventListener('click', e => {
        const cell = e.target.closest('[data-round]');
        if (cell) this._openRound(cell.dataset.round);
      });
      window.matchMedia('(min-width: 1024px)').addEventListener('change', () => this._paintRounds());
      byId('rounds-more').addEventListener('click', () => { this._allRounds = true; motion.size(byId('rounds-card'), () => this._paintRounds()); });
      byId('rounds-list').addEventListener('toggle', e => {
        const d = e.target;
        if (!d.dataset || !d.dataset.round) return;
        if (d.open) this._openRounds.add(d.dataset.round); else this._openRounds.delete(d.dataset.round);
      }, true);
    },
    _openRound(n) {
      this._openRounds.add(String(n));
      if (!this._allRounds && this._rounds.findIndex(r => String(r.round_number) === String(n)) >= 5) this._allRounds = true;
      this._paintRounds();
      const row = document.querySelector('#rounds-list details[data-round="' + n + '"]');
      if (!row) return;
      row.open = true;
      row.scrollIntoView({ block: 'center', behavior: motion.still() ? 'auto' : 'smooth' });
      row.querySelector('summary').focus({ preventScroll: true });
    },
    // player.run: counts losses; names a deck only when every loss is against it and known.
    _runSay(list, p) {
      const ui = MetaScope.ui, n = list.length, lost = list.filter(r => r.result === 'loss'), w = list.filter(r => r.result === 'win').length;
      if (!n) return 'No rounds on file';
      if (!lost.length) return 'Not one loss in ' + n + ' rounds';
      const decks = new Set(lost.map(r => ui.isUnknown(r.opponent_deck) ? '' : r.opponent_deck)), deck = decks.size === 1 ? [...decks][0] : '';
      if (!deck) return 'Won ' + w + ' of ' + n + ' rounds';
      return lost.length === 1 ? 'Lost once, to ' + deck : lost.length === 2 ? 'Lost twice, both times to ' + deck : 'Lost ' + lost.length + ' times, always to ' + deck;
    },
    _paintRun(rounds, player) {
      if (rounds) this._run = { rounds, player };
      if (!this._run) return;
      const { rounds: list, player: p } = this._run;
      const host = byId('run-strip'), ui = MetaScope.ui;
      byId('run-h').textContent = this._runSay(list, p);
      if (!list.length) { host.innerHTML = ''; return; }
      if (!this._runArt) {
        this._runArt = {};
        const got = r => { this._runArt = r || {}; this._paintRun(); this._paintRounds(); this._paintAlso(); };
        // A busy server may refuse the pictures once: ask a second time, the squares stand on their type colour meanwhile.
        MetaScope.deck.arts().then(r => { if (r && Object.keys(r).length) got(r); else setTimeout(() => api('/api/archetype-images').then(got).catch(() => {}), 2500); });
      }
      const first = !host.firstChild;
      const cell = (r, i) => {
        const res = r.result === 'win' || r.result === 'loss' || r.result === 'tie' ? r.result : 'none';
        const word = res === 'none' ? 'no result' : res;
        const who = r.opponent_name ? ' against ' + r.opponent_name + ', ' + (ui.isUnknown(r.opponent_deck) ? 'no list' : r.opponent_deck) : ', no opponent';
        const label = escapeHtml('Round ' + r.round_number + ', ' + word + who);
        return '<li class="' + (res === 'win' ? 'is-win' : res === 'loss' ? 'is-lose' : '') + '" style="--i:' + i + '"' + (ui.isUnknown(r.opponent_deck) ? ' data-type="colorless"' : ' data-art-colour="' + escapeHtml(r.opponent_deck) + '"') + '>' +
          '<button type="button" data-does="fold" data-round="' + r.round_number + '" aria-controls="rounds-list" title="' + label + '" aria-label="' + label + '">' +
          (ui.isUnknown(r.opponent_deck) ? '' : artOfDeck(this._runArt, r.opponent_deck)) + '</button></li>';
      };
      host.innerHTML = '<ol class="run-strip' + (first ? ' is-arriving' : '') + '" style="--run-n:' + Math.max(9, list.length) + '" aria-label="Results round by round">' + list.map(cell).join('') + '</ol>';
      fadeInImages(host);
    },

    // Desktop, the free place beside the scene (law 2: the side column fills the scene's height): the list's key cards as a fan;
    // without a list, the run strip stands there instead of under the heading. The phone keeps its order.
    _paintFill(has) {
      const fill = byId('player-fill'), fan = byId('player-fan'), strip = byId('run-strip'), home = byId('run-h') && byId('run-h').parentNode;
      if (!fill || !fan || !strip || !home) return;
      if (has) {
        const seen = new Set(), keys = (this._cards || []).filter(c => c.card_type === 'Pokemon' && c.card_name && !seen.has(c.card_name) && seen.add(c.card_name))
          .map((c, i) => ({ c, i })).sort((a, b) => (b.c.quantity || 0) - (a.c.quantity || 0) || a.i - b.i).slice(0, 5).sort((a, b) => a.i - b.i).map(x => x.c);
        const art = MetaScope.art; fan.textContent = ''; fan.hidden = !(art && keys.length);
        if (art && keys.length) {
          const f = art.fan(keys.map(c => art.card({ hint: { card_name: c.card_name, card_set: c.set_code || null, card_number: c.card_number || null }, name: c.card_name, w: 72, lazy: false })), { spread: 8 });
          f.classList.remove('art-deal'); fan.appendChild(f);
        }
      } else { fan.hidden = true; }
      if (!this._wide) { this._wide = window.matchMedia('(min-width: 1024px)'); this._wide.addEventListener('change', () => this._placeRun()); }
      this._runInFill = !has; this._placeRun();
    },
    _placeRun() {
      const fill = byId('player-fill'), strip = byId('run-strip'), rounds = byId('rounds-card');
      if (!fill || !strip || !rounds) return;
      // so many squares a line that the strip fills the free place and does not outgrow the scene
      const n = this._run ? this._run.rounds.length : 0; fill.style.setProperty('--fill-n', n <= 10 ? 5 : n <= 12 ? 6 : n <= 21 ? 7 : 9);
      if (this._runInFill && this._wide && this._wide.matches) { if (strip.parentNode !== fill) fill.appendChild(strip); }
      else if (strip.parentNode === fill) rounds.parentNode.insertBefore(strip, rounds);
    },

    // No list: the scene stands on the deck colour with the name, one sentence, no Copy. The rounds stay.
    async _paintNoList(p) {
      let why = 'List not published', way = '<a class="btn btn-secondary btn-xl btn-block see-all" data-does="go" href="' + MetaScope.deck.top(p.tournament_id, p.division) + '">See the top cut lists</a>';
      try {
        const events = await api('/api/settings/tournaments');
        const t = (events || []).find(x => x.id === p.tournament_id);
        if (t && t.decklist_enrichment && t.decklist_enrichment.status === 'not_published') {
          why = 'Lists of this event are not out yet';
          way = '<a class="btn btn-secondary btn-xl btn-block see-all" data-does="go" href="/players?tournament=' + encodeURIComponent(p.tournament_id) + '">See the standings</a>';
        }
      } catch (e) { /* keep the plain sentence */ }
      byId('decklist-card').classList.add('is-empty');
      byId('list-h').textContent = why;
      byId('list-line').hidden = false;
      byId('list-line').textContent = 'The rounds are above.';
      byId('decklist-view-toggle').hidden = true;
      byId('player-decklist').innerHTML = way;
    },

    _fail(e) {
      const page = byId('player-page'), host = byId('player-state');
      page.classList.add('is-failed');
      if (e && e.httpStatus === 404) {
        MetaScope.loads.done('player');
        byId('player-name').textContent = 'Player not found';
        host.innerHTML = '<div class="empty" role="status" data-object="empty:player"><div class="empty-content"><h3 class="empty-title">We do not have this player</h3><p class="empty-desc">The link may be old.</p></div>' +
          '<footer class="empty-foot"><a class="btn btn-primary btn-lg" data-does="go" href="/players"><span data-text>All players</span></a></footer></div>';
        return;
      }
      MetaScope.loads.fail('player', e, { what: 'this player', hosts: [host], retry: () => this.load() });
    },

    async load() {
      const id = byId('player-id-data').value, ui = MetaScope.ui;
      MetaScope.loads.start('player');
      try {
        const data = await api('/api/players/' + id, { timeoutMs: 45000 });
        const p = data.player;
        MetaScope.loads.done('player');
        byId('player-page').classList.remove('is-failed');
        byId('player-state').innerHTML = '';
        byId('player-name').textContent = p.name;
        ui.setTitle(p.name);
        // Every deck on this page opens on this player's event and division.
        document.body.dataset.deckT = p.tournament_id || ''; document.body.dataset.deckDivision = p.division || '';
        const unknown = ui.isUnknown(p.deck_archetype);
        // The scene: the art of the deck stands for the player. Name, place, of how many with which deck.
        const scene = byId('player-scene'), link = scene;
        if (unknown) scene.setAttribute('data-type', 'colorless'); else if (window.MetaArt) MetaArt.colour(scene, p.deck_archetype);
        link.setAttribute('href', unknown ? '/decks/Unknown' : MetaScope.deck.url(p.deck_archetype, { t: p.tournament_id, division: p.division }));
        link.setAttribute('aria-label', unknown ? 'Players without a list' : 'Open ' + p.deck_archetype);
        byId('player-place').textContent = p.final_standing != null ? ordinal(p.final_standing) : '\u2014';
        byId('player-answer-text').textContent = p.final_standing == null ? 'Place not recorded'
          : (p.partial ? 'so far, ' : '') + 'of ' + (p.field_size ? ui.num(p.field_size) : 'all') + (unknown ? ' players' : ' with ' + p.deck_archetype);
        const img = byId('player-cover-img'), hint = data.card_hint || null;
        if (hint || data.card_image_url) {
          loadCardImage(hint, data.card_image_url || null, { priority: 'high' }).then(result => {
            if (!img.isConnected || !result.url) return;
            img.onload = () => img.classList.add('loaded');
            if (window.MetaArt) MetaArt.sized(img, result.url, 460); else img.src = result.url;
          });
        }
        // Three facts, plain: record, games won, Day 2.
        const games = (p.record_wins || 0) + (p.record_losses || 0) + (p.record_ties || 0);
        const fact = (n, l) => '<div class="fact"><dt class="fact-num">' + n + '</dt><dd class="fact-lab">' + l + '</dd></div>';
        byId('player-stat-grid').innerHTML = fact(formatRecord(p), 'record') +
          fact(games ? Math.round((p.record_wins || 0) / games * 100) + '%' : '\u2014', 'games won') +
          fact(p.day2_flag ? 'Yes' : p.partial ? 'Not yet' : 'No', 'made Day 2');
        byId('player-meta').textContent = [eventCity(p.tournament_name), dayMonth(p.tournament_date), divisionName(p.division)].filter(Boolean).join(' \u00b7 ');
        byId('numbers-list').innerHTML = [
          ['Event', escapeHtml(p.tournament_name || '\u2014')], ['Date', escapeHtml(dayMonth(p.tournament_date) || '\u2014')], ['Division', escapeHtml(divisionName(p.division))],
          ['Place', p.final_standing != null ? ordinal(p.final_standing) + (p.partial ? ', so far' : '') : 'Not recorded'], ['Players in the event', p.field_size ? ui.num(p.field_size) : '\u2014'],
          ['Country', p.country ? flagOf(String(p.country).toUpperCase()) + ' ' + escapeHtml(String(p.country).toUpperCase()) : '\u2014'],
        ].map(f => '<div' + (String(f[1]).length > 22 ? ' class="is-long"' : '') + '><dt>' + f[0] + '</dt><dd>' + f[1] + '</dd></div>').join('');
        // Wins, losses and ties add up to the run: one bar, each part with its number and word.
        const numbersAt = byId('numbers-list'), oldRecord = numbersAt.parentNode.querySelector('.record-fig');
        if (oldRecord) oldRecord.remove();
        numbersAt.insertAdjacentHTML('beforebegin', ui.recordBar(p.record_wins, p.record_losses, p.record_ties));

        this._playerName = p.name || '';
        this._deckName   = p.deck_archetype || '';
        this._cards = data.decklist || [];
        this._paintRounds(data.rounds || []);
        this._paintRun(data.rounds || [], p);
        this._paintUsual(p);
        this._paintPeople(p);

        // No list: no Copy, no Cards, no Save image. The rounds stay.
        const has = !!this._cards.length;
        byId('copy-decklist-btn').hidden = !has; byId('copy-decklist-btn').disabled = !has;
        byId('jump-decklist').hidden = !has; byId('download-gallery-btn').hidden = !has;
        byId('player-actions').classList.toggle('is-bare', !has);
        this._paintFill(has);
        if (has) {
          byId('decklist-card').classList.remove('is-empty');
          byId('decklist-view-toggle').hidden = false;
          this._renderDecklist();
        } else {
          await this._paintNoList(p);
        }
      } catch (e) {
        this._fail(e);
      }
    }
  };
  /* @end */

  /* @part people */
  // ---------- Matches: who beat whom (package P6) ----------
  // A page of its own. At rest the last final stands as a scene of two decks, then the rounds as
  // rows: the picked side (or the winner) left, the other right, the winner's picture ringed and larger.
  // All filters stand in one sheet. An older server returns a plain list of at most 1,000 rows:
  // then it is searched and paged here.
  MetaScope.matches = {
    FIRST: 11,                                           // the final and ten rows; then 25 at a time
    limit: 25,
    KEYS: ['q', 'archetype', 'vs', 'tournament', 'round', 'outcome', 'lv'],
    f: { q: '', archetype: '', vs: '', tournament: '', round: '', outcome: '', lv: '' },
    _want: 11,
    _rows: [], _total: 0, _capped: false, _legacy: false, _gen: 0, _in: false, _totals: null,
    _decks: [], _tournaments: [], _images: {},
    _on: false,          // this is the Matches page
    _asPlayer: false,    // the typed words are read as a player, who then has a side
    _people: null,       // whom those words fit
    _qDeck: '',          // the one deck the typed words name: the list is told from its side
    // The Players page still asks for these; there they have nothing to do.
    _initMatches() {}, paintAgainst() {}, paintPick() {}, paintTop() {},
    async init() {
      if (!byId('matches-list')) return;
      this._on = true;
      const kept = MetaScope.views.start({ show: () => this._comeBack() });
      this._skel = byId('people-state').innerHTML;
      this._readAddress();
      this._wire();
      this._placeSearch();
      this._syncControls();
      const pictures = MetaScope.deck.arts().then(all => {
        this._images = all || {}; this.fillArt();
        if (!Object.keys(this._images).length) setTimeout(() => MetaScope.deck.arts().then(r => { this._images = r || {}; this.fillArt(); }), 8000);
      });
      await initDivisionTabs(() => this._scopeChanged(), () => { this.populateFilters(); this.load(); });
      MetaScope.follow.load().then(() => this._markFollowed()).catch(() => {});
      await Promise.all([this.populateFilters(), this.load(), pictures]);
      this._writeUrl();
      MetaScope.views.land(kept ? undefined : null);
    },
    _readAddress() {
      const qs = new URLSearchParams(location.search);
      this.KEYS.forEach(k => { this.f[k] = qs.get(k) || ''; });
      // Older links said result=win, loss or tie.
      if (!this.f.outcome) this.f.outcome = { win: 'won', loss: 'lost', tie: 'tie' }[qs.get('result')] || '';
      this._want = Math.max(this.FIRST, Math.min(500, Number(qs.get('m')) || 0));
    },
    _writeUrl() {
      if (this._sheetOpen()) return;                     // the sheet is a step of its own; its answer is written when it closes
      const url = new URL(location.href), set = (k, v) => { if (v) url.searchParams.set(k, v); else url.searchParams.delete(k); };
      this.KEYS.forEach(k => set(k, this.f[k]));
      ['view', 'result', 'country', 'sort', 'dir', 'n'].forEach(k => set(k, ''));
      set('m', this._want > this.FIRST ? String(this._want) : '');
      history.replaceState(history.state, '', url);
      ssSet(PEOPLE_URL, url.pathname + url.search);
    },
    async _comeBack() {
      clearTimeout(this._searchTimer);
      this._readAddress();
      this._syncControls();
      this._writeUrl();
      await this.load();
    },
    _sheetOpen() { return byId('people-filters').classList.contains('is-open'); },
    // Something was picked. In the sheet the list answers at once and the step is made when it closes.
    _refresh() {
      this._want = this.FIRST;
      if (this._sheetOpen()) { this._dirty = true; this.load(); return; }
      MetaScope.views.step(() => { this._writeUrl(); this.load(); });
    },
    _scopeChanged() { this._want = this.FIRST; this._writeUrl(); this.populateFilters(); this.load(); },
    _narrowed() { return this.KEYS.some(k => k !== 'lv' && this.f[k]); },
    clearFilters() { this.KEYS.forEach(k => { this.f[k] = ''; }); this._syncControls(); this._refresh(); },
    _wire() {
      const search = byId('filter-keyword'), sheet = byId('people-filters');
      search.addEventListener('input', () => {
        this.f.q = search.value.trim();
        this._want = this.FIRST;
        clearTimeout(this._searchTimer);
        this._searchTimer = setTimeout(() => { if (this._sheetOpen()) this._dirty = true; this._writeUrl(); this.load(); }, 250);
      });
      [['filter-archetype', 'archetype'], ['filter-against', 'vs'], ['filter-tournament', 'tournament'],
       ['filter-round', 'round'], ['filter-result', 'outcome']].forEach(([id, key]) => {
        byId(id).addEventListener('change', e => { this.f[key] = e.target.value; if (key === 'archetype') this._paintAgainst(); this._refresh(); });
      });
      byId('matches-more').addEventListener('click', e => { this._dirty = false; MetaScope.sheet.open('people-filters', e.currentTarget); });
      byId('ma-done').addEventListener('click', () => MetaScope.sheet.close());
      byId('ma-clear').addEventListener('click', () => this.clearFilters());
      new MutationObserver(() => {
        if (this._sheetOpen() || !this._dirty) return;
        this._dirty = false;
        MetaScope.views.step(() => this._writeUrl());
      }).observe(sheet, { attributes: true, attributeFilter: ['class'] });
      byId('players-more').addEventListener('click', () => this.showMore());
      byId('people').addEventListener('click', e => {
        const off = e.target.closest('[data-off]'), deck = e.target.closest('[data-deck]'), name = e.target.closest('[data-name]');
        if (off) { this.f[off.dataset.off] = ''; if (off.dataset.off === 'archetype') this.f.vs = ''; }
        else if (deck) { this.f.archetype = deck.dataset.deck; this.f.vs = ''; }
        else if (name) this.f.q = name.dataset.name;
        else {
          const pair = e.target.closest('[data-pair]'), why = e.target.closest('[data-why]');
          if (pair) { const [a, b] = JSON.parse(pair.dataset.pair); MetaScope.pairSheet.open({ deck: a, opponent: b, deckName: this._label(a), opponentName: this._label(b), mirror: a === b, hint: (this._card(a) || {}).card_hint, image: (this._card(a) || {}).card_image_url, opponentHint: (this._card(b) || {}).card_hint, opponentImage: (this._card(b) || {}).card_image_url }, pair); }
          else if (why) this._why(why);
          return;
        }
        this._syncControls();
        this._refresh();
        if (deck || name) window.scrollTo({ top: 0, behavior: motion.still() ? 'auto' : 'smooth' });
      });
      this._wide = window.matchMedia('(min-width: 1024px)');
      this._wide.addEventListener('change', () => { this._placeSearch(); if (this._in) this.render(); });
      document.addEventListener('md:mydeck', () => { this._paintDeckOptions(); if (this._in) this.render(); });
      // Round headings stand under the scope bar while their rows pass.
      const bar = byId('filters-bar');
      if (bar && window.ResizeObserver) new ResizeObserver(() => byId('people').style.setProperty('--people-bar-h', bar.offsetHeight + 'px')).observe(bar);
    },
    // Wide: the search stands in the bar at the head of the list. Phone: first in the sheet. One field.
    _placeSearch() { byId(this._wide.matches ? 'ma-find' : 'ma-find-home').appendChild(byId('ma-search')); },
    _syncControls() {
      const f = this.f;
      byId('filter-keyword').value = f.q;
      setOption(byId('filter-archetype'), f.archetype);
      this._paintAgainst();
      setOption(byId('filter-round'), f.round, 'Round ' + f.round);
      this._paintScopeLock();
      this.paintResults();
      this._paintTags();
    },
    // One event chosen in the scope also fills the event box, unless a link asked for another.
    _paintScopeLock() {
      const sel = byId('filter-tournament'), one = this.f.tournament ? '' : scopeEventId();
      sel.disabled = !!one;
      byId('tournament-hint').hidden = !one;
      const id = one || this.f.tournament, t = this._tournaments.find(x => String(x.id) === id);
      setOption(sel, id, t && eventPick(t));
    },
    // "My deck" stands first when one is pinned.
    _paintDeckOptions() {
      const ui = MetaScope.ui, sel = byId('filter-archetype');
      if (!this._decks.length) return;
      const { known, unknown } = ui.splitKnown(this._decks), pin = ui.myDeck.get(), mine = pin && known.find(d => d.archetype === pin.archetype);
      const opt = (d, label) => '<option value="' + escapeHtml(d.archetype) + '">' + escapeHtml(label) + ' (' + ui.num(d.player_count) + ')</option>';
      sel.innerHTML = '<option value="">All decks</option>' + (mine ? '<option value="' + escapeHtml(mine.archetype) + '">My deck: ' + escapeHtml(ui.deckName(mine)) + '</option>' : '') +
        known.map(d => opt(d, ui.deckName(d))).join('') + (unknown ? opt(unknown, 'No list published') : '');
      setOption(sel, this.f.archetype);
    },
    // The other deck: offered once one deck is chosen.
    _paintAgainst() {
      const f = this.f, ui = MetaScope.ui, sel = byId('filter-against'), on = !!f.archetype && !ui.isUnknown(f.archetype);
      sel.closest('.ma-field').hidden = !on;
      if (!on || f.vs === f.archetype) f.vs = '';
      if (!on) return;
      sel.innerHTML = '<option value="">All other decks</option>' + ui.splitKnown(this._decks).known.filter(d => d.archetype !== f.archetype)
        .map(d => '<option value="' + escapeHtml(d.archetype) + '">' + escapeHtml(ui.deckName(d)) + '</option>').join('');
      setOption(sel, f.vs, f.vs);
    },
    paintResults() {
      const f = this.f, side = this._side(), sel = byId('filter-result');
      // All three always: without a side, two of them say what they wait for.
      sel.innerHTML = [['', 'All results'], ['won', side ? side.label + ' won' : 'Won (pick a deck)', !side], ['lost', side ? side.label + ' lost' : 'Lost (pick a deck)', !side], ['tie', 'Tie']]
        .map(([v, t, off]) => '<option value="' + v + '"' + (off ? ' disabled' : '') + '>' + escapeHtml(t) + '</option>').join('');
      setOption(sel, f.outcome, { won: 'Won', lost: 'Lost' }[f.outcome]);
    },
    // What is on: one tag each under the bar, a press lifts it; the button says how many.
    _paintTags() {
      const f = this.f, ev = this._tournaments.find(t => String(t.id) === f.tournament);
      const on = [['q', f.q && '\u201c' + f.q + '\u201d'], ['archetype', f.archetype && (MetaScope.ui.isUnknown(f.archetype) ? 'No list published' : this._label(f.archetype))],
        ['vs', f.vs && 'against ' + this._label(f.vs)], ['outcome', { won: 'Won', lost: 'Lost', tie: 'Tie' }[f.outcome]],
        ['round', f.round && 'Round ' + f.round], ['tournament', f.tournament && (ev ? eventCity(ev.name) : 'One event')]].filter(x => x[1]);
      byId('matches-more').querySelector('.mm-say').textContent = on.length ? 'Filters, ' + on.length + ' on' : 'Filters';
      const host = byId('matches-tags');
      host.hidden = !on.length;
      host.innerHTML = on.map(([k, t]) => '<button type="button" class="tag tag-lg" data-does="filter" data-off="' + k + '" aria-label="Remove filter: ' + escapeHtml(t) + '"><span class="t-clip">' + escapeHtml(t) + '</span>' + MetaScope.icon('close', 16) + '</button>').join('');
      byId('ma-clear').hidden = !on.length;
      byId('ma-clear').parentElement.classList.toggle('acts--2', !!on.length);
    },
    populateRounds() {
      const sel = byId('filter-round'), max = Math.max(18, ...this._rows.map(m => m.round_number || 0), 0);
      if (sel.options.length > max) return;
      sel.innerHTML = '<option value="">All rounds</option>' + Array.from({ length: max }, (_, i) => '<option value="' + (i + 1) + '">Round ' + (i + 1) + '</option>').join('');
      setOption(sel, this.f.round, 'Round ' + this.f.round);
    },
    _loadEvents() {
      if (!this._eventsP) {
        this._eventsP = api('/api/settings/tournaments').then(rows => (this._tournaments = (rows || []).filter(t => t.scrape_status === 'ok')))
          .catch(e => { this._eventsP = null; throw e; });
      }
      return this._eventsP;
    },
    async populateFilters() {
      const division = getDivision(), signal = batch('people-filters');
      const [decksR, toursR] = await Promise.allSettled([api('/api/decks?division=' + encodeURIComponent(division), { signal }), this._loadEvents()]);
      if (division !== getDivision() || signal.aborted) return;
      // The filters are helpers: they come back quietly, the list stays.
      const lost = [decksR, toursR].find(r => r.status === 'rejected');
      if (lost) MetaScope.loads.fail('people-filters', lost.reason, { keep: true, retry: () => this.populateFilters() });
      else MetaScope.loads.done('people-filters');
      this._decksIn = true;
      if (toursR.status === 'rejected') this._eventsLost = true;
      // Never the names and counts of another division.
      if (decksR.status === 'rejected') byId('filter-archetype').length = 1;
      else { this._decks = decksR.value || []; this._paintDeckOptions(); this._paintAgainst(); }
      if (toursR.status === 'fulfilled') {
        // The list was asked for without knowing which events have no lists yet.
        if (this._eventsLost) { this._eventsLost = false; this.load(); }
        byId('filter-tournament').innerHTML = '<option value="">All events</option>' + this._tournaments.map(t => '<option value="' + t.id + '">' + escapeHtml(eventPick(t)) + '</option>').join('');
        this._paintScopeLock();
        this.paintNotice();
      }
      if (this._in) { this.paintLead(); this.paintDecks(); this.fillArt(); }
      this._paintTags();
    },
    _label(deck) {
      const d = this._decks.find(x => x.archetype === deck);
      return d ? MetaScope.ui.deckName(d) : deck;
    },
    // Whose side the page is told from: a chosen deck, or a searched player.
    _side() {
      const f = this.f;
      if (f.archetype) return MetaScope.ui.isUnknown(f.archetype) ? null : { deck: f.archetype, label: this._label(f.archetype) };
      if (f.q && this._qDeck) return { deck: this._qDeck, label: this._label(this._qDeck) };
      if (!f.q || !this._asPlayer) return null;
      const names = new Set(this._rows.filter(m => !m.mirror && m.side).map(m => m.side === 2 ? m.player2_name : m.player1_name));
      return { deck: '', label: names.size === 1 ? Array.from(names)[0] : '\u201c' + f.q + '\u201d' };
    },

    // ---- Pictures: the artwork window of the deck's card; without one the type's colour and the name
    _art(deck, cls) {
      const none = MetaScope.ui.isUnknown(deck) || !deck, name = none ? 'No list' : deck, A = window.MetaArt;
      return '<span class="art' + (cls ? ' ' + cls : '') + '" data-type="' + ((!none && A && A.typeOf(deck)) || 'colorless') + '">' + (none ? '' : '<img alt="' + escapeHtml(name) + '" data-ma-art="' + escapeHtml(deck) + '">') +
        '<span class="art-name" aria-hidden="true">' + escapeHtml(name) + '</span></span>';
    },
    _sceneArt(deck, cls) {
      return '<span class="scene-art ' + cls + '" aria-hidden="true">' + (MetaScope.ui.isUnknown(deck) || !deck ? '' : '<img alt="" data-ma-art="' + escapeHtml(deck) + '" data-px="420">') + '</span>';
    },
    _type(deck) { return (window.MetaArt && MetaArt.typeOf(deck || '')) || 'colorless'; },
    // The card a deck shows on the Dashboard and on Decks; a version without a row there has its own.
    _card(deck) {
      return this._decks.find(d => d.archetype === deck && d.card_hint) || MetaScope.deck.artOf(this._images, deck) || this._decks.find(d => (d.versions || []).includes(deck)) || null;
    },
    fillArt(root) {
      if (!this._on || !this._decksIn) return;           // first the filter's decks, so a deck never shows two cards
      (root || document.body).querySelectorAll('img[data-ma-art]:not([src])').forEach(img => {
        const m = this._card(img.dataset.maArt);
        if (!m) return;
        const px = Number(img.dataset.px) || 160, show = url => {
          if (!url) return;
          img.onload = () => img.classList.add('loaded');
          if (!img.dataset.px) img.loading = 'lazy';
          if (window.MetaArt) MetaArt.sized(img, url, px); else img.src = url;
        };
        if (m.card_image_url) show(m.card_image_url);
        else if (m.card_hint) loadCardImage(m.card_hint, null).then(r => show(r && r.url));
      });
    },

    // ---- The lead: the last final, or the record of whoever is picked
    // The last match of the newest event on screen: the one in its top round.
    // Several matches in that round (an event still running) name nobody.
    _final() {
      const f = this.f, first = this._rows[0];
      if (!first || f.archetype || f.q || f.round || f.outcome) return null;
      const same = this._rows.filter(m => m.tournament_id === first.tournament_id && m.division === first.division);
      const top = Math.max(...same.map(m => m.round_number || 0)), last = same.filter(m => m.round_number === top);
      return last.length === 1 && last[0].player2_name && (last[0].result === 'win' || last[0].result === 'loss') ? last[0] : null;
    },
    paintLead() {
      const host = byId('matches-pick'), box = byId('matches-lead'), side = this._side(), last = side ? null : this._final();
      const t = this._totals, played = t ? t.won + t.lost + t.tie : 0;
      const one = side && (side.deck || (this._people && this._people.length === 1)) && t && played + t.mirror;
      const html = last ? this._finalHtml(last) : one ? this._recordHtml(side, t, played) : '';
      box.hidden = !html;
      if (host._html === html) return;
      host._html = html;
      host.innerHTML = html;
      this.fillArt(host);
    },
    _finalHtml(m) {
      const ui = MetaScope.ui, w = m.result === 'win' ? 1 : 2, l = 3 - w, dw = m['deck' + w], dl = m['deck' + l];
      const nw = m['deck' + w + '_name'] || dw, nl = m['deck' + l + '_name'] || dl, pw = m['player' + w + '_name'] || '\u2014', pl = m['player' + l + '_name'] || '\u2014';
      const known = !ui.isUnknown(dw) && !ui.isUnknown(dl), mirror = known && dw === dl;
      const where = 'Final in ' + eventCity(m.tournament_name) + (getDivision() === 'all' && m.division ? ', ' + divisionName(m.division) : '');
      const acts = [known ? '<button type="button" class="btn btn-secondary btn-xl" data-does="over" aria-haspopup="dialog" data-pair="' + escapeHtml(JSON.stringify([dw, dl])) + '">See matchup</button>' : '',
        m['player' + w + '_id'] ? '<a class="btn btn-primary btn-xl" data-does="go" href="/players/' + m['player' + w + '_id'] + '">Open winner</a>' : ''].filter(Boolean);
      return '<article class="ma-match" data-object="match:' + m.id + '"' + this._at(m) + '><div class="scene ma-scene ma-scene--two is-lead" data-type="' + this._type(dw) + '">' + this._sceneArt(dw, 'ma-one') + this._sceneArt(dl, 'ma-two') +
        '<div class="scene-text"><span class="badge">' + escapeHtml(where) + '</span><h2 class="t-heading">' + escapeHtml(known && !mirror ? nw + ' beat ' + nl : pw + ' beat ' + pl) + '</h2>' +
        '<p class="t-body">' + escapeHtml(mirror ? 'Both with ' + nw : known ? pw + ' against ' + pl : 'Lists are not published yet') + '</p></div></div>' +
        '<div class="acts acts--' + acts.length + '">' + acts.join('') + '</div></article>';
    },
    // The answer from that side, over the same matches as the rows below. It does not move when a result is filtered.
    _recordHtml(side, t, games) {
      const ui = MetaScope.ui, vs = side.deck && this.f.vs, thin = games < ui.THIN_GAMES;
      const seat = this._rows.find(m => !m.mirror && m.side), deck = side.deck || (seat && seat['deck' + seat.side]) || '', id = seat && seat['player' + seat.side + '_id'];
      const chev = '<i class="row-chev row-chev--go" aria-hidden="true"></i></a>', name = side.deck || id ? '<a data-does="go" ' + (side.deck ? 'class="ma-who-deck" href="/decks/' + encodeURIComponent(side.deck) : 'href="/players/' + id) + '">' + escapeHtml(side.label) + chev : escapeHtml(side.label);
      // Every other page counts mirrors, so this rate says that it does not.
      const num = !games ? '\u2014' : thin ? ui.num(t.won) + '-' + ui.num(t.lost) + (t.tie ? '-' + ui.num(t.tie) : '') : ui.pct((t.won + t.tie / 2) * 100 / games);
      const what = !games ? 'only mirrors so far' : thin ? (t.tie ? 'wins, losses, ties' : 'wins and losses') : 'win rate' + (vs ? ' against ' + this._label(vs) : side.deck && t.mirror ? ' without mirrors' : '');
      this._note = { t, games, deck: !!side.deck };
      return '<article class="ma-match" data-object="' + (side.deck ? 'deck:' : 'player:') + escapeHtml(side.label) + '"><div class="scene ma-scene ' + (vs ? 'ma-scene--two' : 'scene--split') + ' is-lead" data-type="' + this._type(deck) + '">' +
        this._sceneArt(deck, vs ? 'ma-one' : '') + (vs ? this._sceneArt(this.f.vs, 'ma-two') : '') +
        '<div class="scene-text"><h2 class="t-title ma-who">' + name + '</h2><p class="scene-num"><span class="t-number ma-rate">' + num + '</span><span class="t-body ma-unit">' + escapeHtml(what) + '</span></p></div></div>' +
        '<div class="ma-facts" id="matches-total">' + (ui.recordBar(t.won, t.lost, t.tie, 'matches') || '<p class="t-label">No matches with a result yet</p>') +
        '<button type="button" class="btn btn-icon btn-secondary btn-lg" data-does="why" data-why aria-haspopup="dialog" aria-label="How this is counted">' + MetaScope.icon('info') + '</button></div>' +
        (vs ? '<div class="acts"><button type="button" class="btn btn-secondary btn-xl" data-does="over" aria-haspopup="dialog" data-pair="' + escapeHtml(JSON.stringify([side.deck, this.f.vs])) + '">See matchup</button></div>' : '') + '</article>';
    },
    _why(opener) {
      const n = this._note || { t: {}, games: 0 }, ui = MetaScope.ui, m = n.t.mirror || 0;
      let el = byId('ma-why');
      if (!el) {
        el = document.createElement('div');
        el.id = 'ma-why'; el.className = 'sheet sheet--dialog'; el.hidden = true;
        el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-labelledby', 'ma-why-title');
        el.innerHTML = '<div class="sheet-head"><h2 class="sheet-title" id="ma-why-title" tabindex="-1">How this is counted</h2><button class="sheet-close btn btn-icon btn-secondary btn-lg" type="button" data-does="close" aria-label="Close"></button></div><div class="sheet-body ma-why"></div>';
        document.body.appendChild(el);
      }
      el.querySelector('.sheet-body').innerHTML = ['A tie counts as half a win.', m ? ui.num(m) + (n.deck ? (m === 1 ? ' mirror is' : ' mirrors are') : (m === 1 ? ' match between them is' : ' matches between them are')) + ' not counted.' : '',
        n.games < ui.THIN_GAMES ? 'Only ' + ui.num(n.games) + (n.games === 1 ? ' game' : ' games') + ' so far, so read it as a hint.' : ''].filter(Boolean).map(s => '<p class="t-body">' + s + '</p>').join('');
      MetaScope.sheet.open('ma-why', opener);
    },
    // Several people fit the words: no record, the names to pick from. Their matches stay in the list.
    paintNames() {
      const host = byId('matches-names'), f = this.f, side = this._side(), many = {}, all = getDivision() === 'all', words = f.q.toLowerCase();
      host.hidden = !side || !!side.deck || !this._people || this._people.length < 2;
      if (host.hidden) { host.innerHTML = ''; return; }
      this._people.forEach(g => { many[g.name] = (many[g.name] || 0) + 1; });
      host.innerHTML = '<h2 class="t-heading">Which player is it?</h2><ul class="item-group rows rows--m">' + this._people.slice(0, 6).map(g => {
        const minor = g.division && g.division !== 'masters', c = (g.country || '').toUpperCase(), last = g.rows[0];
        const text = this._art(last.deck_archetype, 'item-media') + '<span class="item-content"><span class="item-title">' + escapeHtml(g.name) + '</span><span class="item-desc">' +
          escapeHtml([c ? flagOf(c) + ' ' + c : '', minor ? (all ? divisionName(g.division) + ', ' : '') + eventCity(last.tournament_name) : ''].filter(Boolean).join(' \u00b7 ')) + '</span></span><span class="item-actions"><i class="row-chev row-chev--go" aria-hidden="true"></i></span>';
        // A name the search cannot tell from another one opens that player's own page.
        return '<li>' + (many[g.name] > 1 || g.name.toLowerCase() === words || minor ? '<a class="item row-m" data-does="go" href="/players/' + last.id + '">' + text + '</a>'
          : '<button type="button" class="item row-m" data-does="pick" data-name="' + escapeHtml(g.name) + '">' + text + '</button>') + '</li>';
      }).join('') + '</ul>' + (this._people.length > 6 ? '<p class="t-label mod-line">Type more of the name to see others.</p>' : '');
      this.fillArt(host);
    },
    // The way to a deck's record: your pinned deck first, then the most played.
    // Wide: two beside the final. Phone: three to swipe, under the matches.
    paintDecks() {
      const side = byId('matches-side'), low = byId('matches-decks'), ui = MetaScope.ui, rest = !this._narrowed() && this._decks.length > 0;
      const known = ui.splitKnown(this._decks).known.slice().sort((a, b) => b.player_count - a.player_count), pin = ui.myDeck.get(), mine = pin && known.find(d => d.archetype === pin.archetype);
      const wide = this._wide.matches && !byId('matches-lead').hidden, decks = (mine ? [mine] : []).concat(known.filter(d => d !== mine)).slice(0, wide ? 2 : 3);
      const tile = d => '<button type="button" class="tile lit' + (wide ? ' tile--side' : '') + '" data-does="pick" data-type="' + this._type(d.archetype) + '" data-deck="' + escapeHtml(d.archetype) + '">' + this._art(d.archetype) +
        '<span class="tile-text"><span class="t-label">' + (d === mine ? 'Your deck' : 'Record of') + '</span><span class="tile-name"><span class="t-clip">' + escapeHtml(ui.deckName(d)) + '</span><i class="row-chev row-chev--go" aria-hidden="true"></i></span>' +
        '<span class="tile-num">' + ui.num(d.games) + '</span><span class="t-label">games</span></span></button>';
      side.innerHTML = rest && wide ? decks.map(tile).join('') : '';
      byId('matches-lead').classList.toggle('has-side', rest && wide);
      low.hidden = !rest || wide;
      low.innerHTML = low.hidden ? '' : '<h2 class="t-heading">See who a deck beat</h2><div class="tiles-swipe">' + decks.map(tile).join('') + '</div>';
      this.fillArt(byId('people'));
    },

    // ---- Asking
    _params() {
      const f = this.f, p = new URLSearchParams();
      p.set('division', getDivision());
      if (f.archetype || this._qDeck) p.set('archetype', f.archetype || this._qDeck);
      if (f.vs && f.archetype && !MetaScope.ui.isUnknown(f.archetype)) p.set('opponent', f.vs);
      if (f.round) p.set('round', f.round);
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
      return api('/api/matches?' + p.toString(), { timeoutMs: 45000, signal: this._signal });
    },
    async _fetchLegacy(first) {
      const f = this.f, q = f.q.toLowerCase();
      let rows = first;
      if (q) {
        const asks = [this._fetch({ player: f.q })];
        const deck = !f.archetype && this._decks.find(d => d.archetype.toLowerCase().includes(q));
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
        (!f.round || String(m.round_number) === f.round) && (f.outcome !== 'tie' || m.result === 'tie'));
    },
    async _page(offset, limit) {
      const f = this.f;
      if (!this._legacy) {
        const extra = { paged: 1, limit, offset };
        const skip = this._skipIds();
        if (skip.length) extra.skip = skip.join(',');
        // Words that name no deck are read as a player, so the player gets a side.
        if (!offset) {
          const gen = this._gen, named = f.q && !f.archetype ? await this._namesDeck(f.q) : [];
          if (gen !== this._gen) return { rows: [], total: 0 };
          this._asPlayer = !!f.q && !f.archetype && !named.length;
          // "Steven" is also a deck's first word: the words come down to one deck only when they fit no player.
          const one = named.length === 1 && !MetaScope.ui.isUnknown(named[0].archetype) ? named[0].archetype : '';
          const alone = one && !(await this._whoFits(f)).length;
          if (gen !== this._gen) return { rows: [], total: 0 };
          this._qDeck = alone ? one : '';
        }
        const ask = asPlayer => {
          const o = Object.assign({}, extra);
          if (f.q && !this._qDeck) o[asPlayer ? 'player' : 'q'] = f.q;
          const sided = asPlayer || this._qDeck || (f.archetype && !MetaScope.ui.isUnknown(f.archetype));
          if (sided && f.outcome) o.outcome = f.outcome;
          else if (f.outcome === 'tie') o.result = 'tie';
          return this._fetch(o);
        };
        // A record belongs to one person: who does the name fit?
        const who = !offset && this._asPlayer ? this._whoFits(f) : null;
        let data = await ask(this._asPlayer);
        if (!offset) this._people = who ? await who : null;
        // No player by that name: search everything, as before.
        if (!offset && this._asPlayer && data && !data.total && !(data.totals && data.totals.won + data.totals.lost + data.totals.tie)) {
          this._asPlayer = false;
          data = await ask(false);
        }
        // The words stopped naming a player: "won" and "lost" have nobody left.
        if (!offset && !this._asPlayer && !this._qDeck && (f.outcome === 'won' || f.outcome === 'lost') && (!f.archetype || MetaScope.ui.isUnknown(f.archetype))) {
          f.outcome = '';
          this._writeUrl();
        }
        if (data && !Array.isArray(data)) return { rows: data.rows || [], total: data.total, totals: data.totals };
        const gen = this._gen;
        const all = await this._fetchLegacy(f.q ? null : data);
        if (gen !== this._gen) return { rows: [], total: 0 };
        this._legacy = true;
        this._all = all;
      }
      return { rows: this._all.slice(offset, offset + limit), total: this._all.length };
    },
    // One entry per name and country; for Seniors and Juniors one per event.
    _whoFits(f) {
      const p = new URLSearchParams({ division: getDivision(), group: '1', name: f.q });
      if (f.tournament) p.set('tournament', f.tournament);
      return api('/api/players?' + p.toString(), { timeoutMs: 20000, signal: this._signal }).catch(() => []);
    },
    async _namesDeck(q) {
      let decks = [];
      try { decks = await api('/api/decks?division=' + encodeURIComponent(getDivision())); } catch (e) { /* read as a player */ }
      return (decks || []).filter(d => MetaScope.ui.matchesWords(d.archetype + ' ' + (d.display_name || ''), q));
    },
    // Rows on screen stay at full strength until the new ones stand; only the first load shows grey shapes.
    async load(retry) {
      // The Players page switched to Matches: that is this page's own address.
      if (!this._on) { location.replace('/matches' + location.search.replace(/([?&])view=matches&?/, '$1')); return; }
      const gen = ++this._gen, f = this.f, state = byId('people-state'), box = byId('players-matches'), done = byId('ma-done'), loads = MetaScope.loads;
      // Without a side there is no "won" or "lost" to filter by.
      if (!f.archetype && !f.q && f.outcome && f.outcome !== 'tie') { f.outcome = ''; this._writeUrl(); }
      if (f.vs && (!f.archetype || f.vs === f.archetype)) { f.vs = ''; this._writeUrl(); }
      this._signal = batch('people');
      this._paintScopeLock();
      this._paintTags();
      if (!retry) {
        loads.forget('people');
        if (!this._rows.length) { state.innerHTML = this._skel; box.hidden = true; }
      }
      box.setAttribute('aria-busy', 'true');
      done.dataset.loading = 'true';
      loads.start('people');
      const settle = () => { box.removeAttribute('aria-busy'); delete done.dataset.loading; };
      try {
        if (this._legacy) {
          const all = await this._fetchLegacy();
          if (gen !== this._gen) return;
          this._all = all;
        }
        try { await this._loadEvents(); } catch (e) { /* the list still loads, unfiltered */ }
        if (gen !== this._gen) return;
        const res = await this._page(0, this._want);
        if (gen !== this._gen) return;
        loads.done('people');
        settle();
        const first = !this._in;
        Object.assign(this, { _rows: res.rows, _total: res.total, _totals: res.totals || null, _in: true });
        state.innerHTML = '';
        box.hidden = false;
        this.populateRounds();
        this.paintNotice();
        this.render(first);
      } catch (e) {
        if (gen !== this._gen) return;
        settle();
        this._rows = [];
        box.hidden = byId('players-more').hidden = byId('matches-lead').hidden = byId('matches-names').hidden = byId('matches-decks').hidden = true;
        byId('people-count').textContent = 'Matches';
        byId('matches-shown').textContent = '';
        loads.fail('people', e, { what: 'the matches for ' + _scopeWord(), hosts: [state], retry: () => this.load(true) });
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
        this._writeUrl();
      } catch (e) { if (e && e.name !== 'AbortError') toast('Could not load more matches. Try again.', 'error'); }
      finally { btn.disabled = false; }
    },
    // The newest event may have results before its lists. With nothing picked, start on the newest
    // event people can learn from; a search or any filter brings the unpublished events back in.
    _skipIds() {
      const f = this.f;
      // With a deck, a result filter does not bring in events that cannot hold it.
      if (f.tournament || scopeEventId() || (f.lv !== 'hide' && (f.q || f.round || (f.outcome && !f.archetype)))) return [];
      return this._tournaments.filter(t => t.decklist_enrichment && t.decklist_enrichment.status === 'not_published').map(t => String(t.id));
    },
    paintNotice() {
      if (!this._on || (!this._tournaments.length && !scopeEventId())) return;
      const host = byId('matches-notice'), f = this.f, list = this._tournaments.slice().sort((a, b) => String(b.date).localeCompare(String(a.date)));
      const unpublished = t => t && t.decklist_enrichment && t.decklist_enrichment.status === 'not_published';
      const newest = list[0], event = f.tournament || scopeEventId(), here = !!newest && event === String(newest.id);
      host.hidden = !(unpublished(newest) && (!event || here));
      if (host.hidden) { host.innerHTML = ''; return; }
      // One button shows or hides that event; a second goes to the newest with lists.
      const skipped = !this._legacy && this._skipIds().includes(String(newest.id)), city = eventCity(newest.name), next = !scopeEventId() && list.find(t => !unpublished(t));
      // A deck cannot be found in an event without lists: no button to it then.
      const one = !!f.archetype && !MetaScope.ui.isUnknown(f.archetype), toggle = !(one && skipped) && (skipped || !scopeEventId());
      const say = !skipped ? (here ? 'All events' : 'Hide ' + city) : (f.q || f.round || f.outcome ? 'Show ' : 'Only ') + city;
      const was = host.querySelector('details'), open = was ? was.open : here;
      const acts = (toggle ? '<button type="button" class="btn btn-secondary btn-lg" data-does="filter" data-lv>' + escapeHtml(say) + '</button>' : '') +
        (next ? '<button type="button" class="btn btn-secondary btn-lg" data-does="filter" data-jump>Only ' + escapeHtml(eventCity(next.name)) + '</button>' : '');
      host.innerHTML = '<div class="item-group rows folds"><details class="fold"' + (open ? ' open' : '') + '><summary class="item" data-does="fold"><span class="item-content"><span class="item-title">' + escapeHtml(city) + ' has no lists yet</span><span class="item-desc">' +
        (skipped ? 'Its matches are left out here' : 'Its matches show no decks') + '</span></span><span class="item-actions"><i class="row-chev" aria-hidden="true"></i></span></summary><div class="fold-body"><p class="t-label">' + this._checked(newest) + '</p><div class="acts acts--' + (toggle && next ? 2 : 1) + '">' + acts + '</div></div></details></div>';
      const pick = t => { f.tournament = t ? String(t.id) : ''; };
      const on = (sel, fn) => { const b = host.querySelector(sel); if (b) b.addEventListener('click', () => { fn(); this._syncControls(); this._refresh(); window.scrollTo({ top: 0 }); }); };
      on('[data-lv]', () => {
        if (!skipped) { f.lv = 'hide'; if (here) pick(null); return; }
        // With other filters on, the event only has to come back into the list.
        const others = f.q || f.round || f.outcome;
        f.lv = '';
        if (!others) pick(newest);
      });
      on('[data-jump]', () => pick(next));
    },

    _checked(t) {
      const at = t.last_scraped_at || (t.decklist_enrichment || {}).checked_at || '';
      return at ? 'Last checked ' + dayMonth(at) + '.' : 'Lists appear here once they are published.';
    },

    // ---- The rows
    // Where a row's deck names lead: this event, this division.
    _at(m) { return ' data-deck-t="' + escapeHtml(String(m.tournament_id || '')) + '" data-deck-division="' + escapeHtml(m.division || '') + '"'; },
    // The chosen side stands left; without one the winner does. A mirror has no side.
    _facing(m, side) {
      if (side && !m.mirror && m.side ? m.side !== 2 : m.result !== 'loss') return m;
      return Object.assign({}, m, {
        player1_id: m.player2_id, player1_name: m.player2_name, deck1: m.deck2, deck1_name: m.deck2_name,
        player2_id: m.player1_id, player2_name: m.player1_name, deck2: m.deck1, deck2_name: m.deck1_name,
        result: m.result === 'win' ? 'loss' : m.result === 'loss' ? 'win' : m.result,
      });
    },
    // One match, one sentence: "Vera Moreau beat Umar Santos", between the two decks. It opens in place.
    _row(m, side) {
      const ui = MetaScope.ui, x = this._facing(m, side), r = x.result, bye = !x.player2_name;
      const verb = bye ? 'had no opponent' : r === 'win' ? 'beat' : r === 'loss' ? 'lost to' : r === 'tie' ? 'tied with' : 'against';
      const seat = (n, won) => {
        const id = x['player' + n + '_id'], name = x['player' + n + '_name'] || '\u2014', deck = x['deck' + n], none = ui.isUnknown(deck);
        const tile = (href, label, text) => (href ? '<a class="tile" data-does="go" href="' + href + '">' : '<span class="tile is-none">') + '<span class="tile-text"><span class="t-label">' + label + '</span><span class="tile-name"><span class="t-clip">' + escapeHtml(text) + '</span>' +
          (href ? '<i class="row-chev row-chev--go" aria-hidden="true"></i>' : '') + '</span></span>' + (href ? '</a>' : '</span>');
        return [tile(id ? '/players/' + id : '', won ? 'Winner' : r === 'tie' ? 'Player' : r === 'win' || r === 'loss' ? 'Loser' : 'Player', name),
          tile(none ? '' : '/decks/' + encodeURIComponent(deck), ui.myDeck.is(deck) ? 'My deck' : 'Deck', none ? 'No list yet' : x['deck' + n + '_name'] || deck)];
      };
      const bare = ui.isUnknown(x.deck1) && (bye || ui.isUnknown(x.deck2));
      const a = seat(1, r === 'win'), b = bye ? [] : seat(2, r === 'loss');
      const facts = [['Event', eventCity(m.tournament_name) + ', ' + dayMonth(m.tournament_date)], ['Round', m.round_number || '?'], m.table_number ? ['Table', m.table_number] : null, m.division ? ['Division', divisionName(m.division)] : null].filter(Boolean);
      return '<li><details class="row-m ma-row' + (bare ? ' is-bare' : '') + '" data-object="match:' + m.id + '"' + this._at(m) + '><summary class="item" data-does="fold"><span class="versus">' + (bare ? '' : this._art(x.deck1, r === 'win' ? 'is-win' : '')) +
        '<span class="ma-mid"><span class="item-title" data-pid="' + (x.player1_id || '') + '">' + escapeHtml(x.player1_name || '\u2014') + '</span><span class="item-desc">' + verb + ' <span data-pid="' + (x.player2_id || '') + '">' + escapeHtml(x.player2_name || '') + '</span></span></span>' +
        (bare ? '' : bye ? '<span class="art is-bye" aria-hidden="true"></span>' : this._art(x.deck2, r === 'loss' ? 'is-win' : '')) + '</span><span class="item-actions"><i class="row-chev" aria-hidden="true"></i></span></summary>' +
        '<div class="row-more"><div class="tiles-2">' + [a[0], b[0], a[1], b[1]].filter(Boolean).join('') + '</div><dl class="row-facts">' + facts.map(([k, v]) => '<div><dt>' + k + '</dt><dd>' + escapeHtml(String(v)) + '</dd></div>').join('') + '</dl></div></details></li>';
    },
    _headline(rows) {
      const ui = MetaScope.ui, f = this.f, n = ui.num(this._total) + (this._legacy && this._capped ? ' or more' : '');
      if (!rows.length) return 'Matches';
      if (f.q || f.archetype || f.round || f.outcome) return n + (this._total === 1 ? ' match' : ' matches');
      return 'Latest matches in ' + eventCity(rows[0].tournament_name);
    },
    _markFollowed() {
      byId('matches-list').querySelectorAll('[data-pid]').forEach(e => e.classList.toggle('is-followed', MetaScope.follow._ids.has(Number(e.dataset.pid))));
      MetaScope.follow.mark(byId('matches-list'));
    },
    render(first) {
      if (!this._on) return;
      const ui = MetaScope.ui, rows = this._rows, list = byId('matches-list'), more = byId('players-more'), shown = byId('matches-shown'), side = this._side();
      this.paintResults();
      this._paintTags();
      this.paintLead();
      this.paintNames();
      this.paintDecks();
      const last = side ? null : this._final(), left = this._total - rows.length;
      byId('people-count').textContent = this._headline(rows);
      byId('ma-done').textContent = !rows.length ? 'Close' : this._total > 999 ? 'Show ' + ui.num(this._total) : 'Show ' + this._total + (this._total === 1 ? ' match' : ' matches');
      more.hidden = left <= 0;
      more.textContent = 'Show ' + Math.min(this.limit, Math.max(left, 0)) + ' more';
      shown.textContent = left > 0 ? ui.num(rows.length) + ' of ' + ui.num(this._total) + ' matches' : '';
      if (!rows.length) {
        list.innerHTML = '<div class="empty" role="status" data-object="empty:matches"><p class="empty-title">' + (this.f.archetype ? 'No matches with this deck' : 'No matches found') + '</p>' +
          (this._narrowed() ? '<div class="empty-foot"><button type="button" class="btn btn-primary btn-lg" data-does="filter" data-clear>Clear filters</button></div>' : '') + '</div>';
        const c = list.querySelector('[data-clear]');
        if (c) c.addEventListener('click', () => this.clearFilters());
        return;
      }
      // One group per round. The event is in the heading above; another event is named with its rounds.
      const groups = [], at = rows[0].tournament_id, plain = !this._narrowed() || !!this.f.tournament;
      rows.filter(m => m !== last).forEach(m => {
        const g = groups[groups.length - 1], key = m.tournament_id + '|' + m.round_number;
        if (g && g.key === key) g.rows.push(m);
        else groups.push({ key, name: (plain && m.tournament_id === at ? '' : eventCity(m.tournament_name) + ', round ') + (m.round_number || '?'), rows: [m] });
      });
      const open = new Set([...list.querySelectorAll('details[open]')].map(d => d.dataset.object));
      list.innerHTML = groups.map(g => '<section class="ma-round"><h3 class="t-strong">' + escapeHtml(/,/.test(g.name) ? g.name : 'Round ' + g.name) + '</h3><ul class="item-group rows rows--m">' + g.rows.map(m => this._row(m, side)).join('') + '</ul></section>').join('');
      list.querySelectorAll('details').forEach(d => { if (open.has(d.dataset.object)) d.open = true; });
      if (first) { const r = list.querySelector('.rows'); if (r) r.classList.add('is-arriving'); }
      this.fillArt(list);
      this._markFollowed();
    }
  };
  /* @end */

  // ---------- People: latest winners, one row per person, who you follow ----------
  const PEOPLE_ALL = 'mdPeopleAll', PEOPLE_EACH = 'mdPeopleEach', FOLLOW_SHOWN = 5;
  const ordinal = n => {
    const t = n % 100, u = n % 10;
    return MetaScope.ui.num(n) + (t > 10 && t < 14 ? 'th' : u === 1 ? 'st' : u === 2 ? 'nd' : u === 3 ? 'rd' : 'th');
  };
  const dayMonth = v => {
    const d = new Date(String(v || '').slice(0, 10) + 'T00:00:00Z');
    return isNaN(d) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).replace('Sept', 'Sep');
  };

  // Row parts shared by the Players page and the player page (shadcn item anatomy, space.css rows).
  const _ROW_CHEV = '<i class="row-chev" aria-hidden="true"></i>', _ROW_GO = '<i class="row-chev row-chev--go" aria-hidden="true"></i>';
  // The deck's picture: players have no photo, their deck's art stands for them.
  const deckArt = (hint, url, lazy) => hint && hint.card_name
    ? '<img class="arch-thumb arch-thumb-ph face-img" width="245" height="342" alt=""' + (lazy === false ? '' : ' loading="lazy"') + cardImageAttrs(hint, url) + '>' : '';
  const artOfDeck = (map, deck) => {
    const m = MetaScope.ui.isUnknown(deck) ? null : MetaScope.deck.artOf(map, deck), meta = m && typeof m === 'object' ? m : { card_image_url: m || null };
    return deckArt(meta.card_hint, meta.card_image_url);
  };
  const _tileIcon = d => '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + d + '</svg>';
  const _IC = {
    person: _tileIcon('<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>'),
    deck: _tileIcon('<rect x="3" y="6" width="11" height="15" rx="2"/><path d="M8 3h9a2 2 0 0 1 2 2v12"/>'),
    star: _tileIcon('<path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1.1 5.8-5.3-2.8-5.3 2.8 1.1-5.8-4.3-4.1 5.9.8z"/>'),
    check: _tileIcon('<path d="M5 12.5l4.5 4.5L19 7.5"/>'),
    more: _tileIcon('<path d="M12 5v14M5 12h14"/>'),
  };
  // Follow as an action tile: the state stands in words, not only in colour.
  const followTile = (p, cls) => {
    const e = personOf(p), on = MetaScope.follow.has(p);
    return '<button type="button" class="' + (cls || 'act-tile') + ' player-follow" data-does="pin" data-follow="' + escapeHtml(JSON.stringify(e)) + '" aria-pressed="' + on + '">' +
      '<span class="follow-off">' + _IC.star + '</span><span class="follow-on">' + _IC.check + '</span><span data-label>' + (on ? 'Following' : 'Follow') + '</span></button>';
  };
  const factRows = list => '<dl class="row-facts">' + list.filter(Boolean).map(f => '<div><dt>' + f[0] + '</dt><dd>' + f[1] + '</dd></div>').join('') + '</dl>';

  /* @part people */
  Object.assign(MetaScope.players, {
    _winners: null, _grouped: false, _sorted: false, _followAll: false, _winGen: 0,
    _openPeople: new Set(), _openRows: new Set(),
    // Nothing searched and nothing filtered.
    _bare() {
      const f = this.f;
      return this.state.mode === 'standings' && !f.q && !f.archetype && !f.country && !f.tournament;
    },
    // The winners stand above the standings while nothing narrows the list.
    _winnersView() { return this._bare(); },
    // A name is searched and the finishes of one person fold into one row.
    _perPerson() { return !!this.f.q && !this._fromPlace() && !this._eachChosen; },

    _initPeople(more) {
      this._eachChosen = ssGet(PEOPLE_EACH) === '1';
      if (more) this._takeMore(more);
      this._skel = byId('sk-people-t').innerHTML;
      const people = byId('people');
      people.addEventListener('click', e => {
        const star = e.target.closest('[data-follow]');
        if (star) { MetaScope.follow.press(star); return; }
        const event = e.target.closest('[data-event]');
        if (event) {
          e.preventDefault();
          this.f.tournament = event.dataset.event;
          setOption(byId('filter-tournament'), this.f.tournament);
          this._refresh();
          this._listTop();
          return;
        }
        // A tag that is on: its cross takes that filter off.
        const off = e.target.closest('[data-off]');
        if (off) {
          this.f[off.dataset.off] = '';
          this._syncControls();
          this._paintScopeLock();
          this._refresh();
        }
      });
      // A row that opens is remembered, so a repaint leaves it open.
      people.addEventListener('toggle', e => {
        const d = e.target;
        if (!d.dataset || !d.dataset.id) return;
        const set = d.dataset.person ? this._openPeople : this._openRows, k = d.dataset.person || d.dataset.id;
        if (d.open) set.add(k); else set.delete(k);
      }, true);
      byId('people-more').addEventListener('click', e => MetaScope.sheet.open('people-filters', e.currentTarget));
      byId('people-why').addEventListener('click', e => MetaScope.sheet.open('people-why-sheet', e.currentTarget));
      // Desktop shows four winner tiles in one line, the phone a row of twelve to swipe.
      this._wideQ = window.matchMedia('(min-width: 1024px)');
      this._wideQ.addEventListener('change', () => this._paintWinners());
      byId('people-apply').addEventListener('click', () => MetaScope.sheet.close());
      byId('people-clear').addEventListener('click', () => this.clearFilters());
      byId('follow-more').addEventListener('click', () => {
        this._followAll = !this._followAll;
        motion.size(byId('players-follow'), () => this._paintFollowed());
      });
      byId('people-per').addEventListener('click', e => {
        const b = e.target.closest('.seg-item');
        if (!b || b.getAttribute('aria-pressed') === 'true') return;
        this._eachChosen = b.dataset.mode === 'each';
        this._paintPer();
        ssSet(PEOPLE_EACH, this._eachChosen ? '1' : null);
        this.state.shown = this.FIRST;
        this._openPeople.clear();
        this._writeUrl();
        this.load();
      });
      this._paintPer();
      document.addEventListener('md:follow', () => this._followChanged());
      document.addEventListener('md:followed', () => this._followLanded());
      this._paintPeople();
      this._loadFollowed();
    },
    _paintPer() {
      document.querySelectorAll('#people-per .seg-item').forEach(b => b.setAttribute('aria-pressed', String((b.dataset.mode === 'each') === !!this._eachChosen)));
    },
    // A new list is read from its top.
    _listTop() {
      const bar = byId('people-list');
      if (bar.getBoundingClientRect().top < 0) bar.scrollIntoView({ block: 'start' });
    },
    // The parts around the list: the filter bar's count and tags, who you follow, one row per what.
    _paintPeople() {
      const standings = this.state.mode === 'standings', division = getDivision(), ui = MetaScope.ui;
      const keys = this.KEYS[this.state.mode].filter(k => k !== 'q' && k !== 'lv' && this.f[k]);
      byId('people-more').querySelector('[data-text]').textContent = 'Filters' + (keys.length ? ', ' + keys.length + ' on' : '');
      // What is on, as tags with a cross (the bar's own state).
      const say = {
        archetype: v => { const d = this._decks.find(x => x.archetype === v); return ui.isUnknown(v) ? 'No list' : d ? ui.deckName(d) : v; },
        vs: v => 'vs ' + v,
        country: v => flagOf(v) + ' ' + v,
        tournament: v => { const t = this._tournaments.find(x => String(x.id) === String(v)); return t ? eventCity(t.name || t.url) : 'One event'; },
        round: v => 'Round ' + v,
        outcome: v => ({ won: 'Won', lost: 'Lost', tie: 'Tie' }[v] || v),
      };
      const tags = byId('people-tags');
      tags.hidden = !keys.length;
      tags.innerHTML = keys.map(k => '<button type="button" class="tag tag-lg" data-does="filter" data-off="' + k + '" aria-label="' + escapeHtml('Remove the filter ' + say[k](this.f[k])) + '">' +
        escapeHtml(say[k](this.f[k])) + '<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M9 3 3 9M3 3l6 6"/></svg></button>').join('');
      byId('people-clear').disabled = !this._narrowed();
      byId('people-per').hidden = !(standings && this.f.q && !this._fromPlace() && (division === 'masters' || division === 'all'));
      byId('people-apply').querySelector('[data-text]').textContent = standings ? 'Show players' : 'Show matches';
      this._paintFollowed();
    },
    _leaveWinners() {
      this._winGen += 1;
      byId('players-winners').hidden = true;
    },
    // Latest winners: asked beside the standings, never in their place.
    async _loadWinners(retry) {
      const gen = ++this._winGen, division = getDivision(), signal = batch('people-winners');
      const box = byId('players-winners'), loads = MetaScope.loads, ui = MetaScope.ui;
      box.hidden = false;
      if (!retry) { loads.forget('people-winners'); if (this._winners) ui.stale(box, true); }
      loads.start('people-winners');
      try {
        const [events] = await Promise.all([api('/api/winners?division=' + encodeURIComponent(division), { timeoutMs: 45000, signal }),
          this._loadEvents().catch(() => {})]);   // a waiting event says when it was last looked at
        if (gen !== this._winGen || division !== getDivision() || !this._bare()) return;
        loads.done('people-winners');
        this._winners = events || [];
        this._paintWinners();
        ui.land(box);
      } catch (e) {
        if (gen !== this._winGen || !this._bare()) return;
        ui.stale(box, false);
        box.hidden = true;
        loads.fail('people-winners', e, { keep: true, retry: () => this._loadWinners(true) });
      }
    },
    // When an event was last looked at, "Last checked 8 Dec 2026". When the next look is due nobody knows here.
    _checked(id) {
      const t = this._tournaments.find(x => x.id === id), day = t && _stampDay(t.last_scraped_at);
      return day ? 'Last checked ' + day + '.' : '';
    },
    // One tile per event with a winner: the art of the deck that won, the event, the winner, the record.
    // An event without places is no box: one quiet line at the end.
    _paintWinners() {
      const box = byId('players-winners');
      if (!box || box.hidden || !this._winners) return;
      const ui = MetaScope.ui, all = getDivision() === 'all', list = byId('winners-list');
      const done = this._winners.filter(e => e.top.length), waiting = this._winners.filter(e => !e.top.length);
      const shown = this._earlier ? done : done.slice(0, this._wideQ && this._wideQ.matches ? 4 : 12), first = done[0];
      const short = v => dayMonth(v).replace(/ \d{4}$/, '');
      const tile = (e, i) => {
        const w = e.top[0], known = !ui.isUnknown(w.deck), deck = known ? w.deck : 'List not published';
        const pic = known ? artOfDeck(this._archImages, w.deck) : '';
        return '<a class="tile lit' + (i === 0 ? ' is-lead' : '') + '" href="/players/' + w.player_id + '" data-does="go" data-object="event:' + e.tournament_id + (e.division || '') + '"' +
          (known ? ' data-art-colour="' + escapeHtml(w.deck) + '"' : ' data-type="colorless"') +
          ' aria-label="' + escapeHtml(w.name + ' won ' + eventCity(e.name) + ', ' + dayMonth(e.date) + ', with ' + deck + ', ' + formatRecord(w)) + '">' +
          '<span class="art">' + (pic || '<span class="art-name">' + escapeHtml(deck) + '</span>') + '</span>' +
          '<span class="tile-text"><span class="t-label">' + escapeHtml(eventCity(e.name)) + (all ? ' \u00b7 ' + escapeHtml(divisionName(e.division)) : '') + '</span>' +
          '<span class="tile-name"><span class="t-clip">' + escapeHtml(w.name) + '</span>' + _ROW_GO + '</span>' +
          '<span class="tile-num">' + formatRecord(w) + '</span><span class="t-label t-clip">' + escapeHtml(deck) + '</span></span></a>';
      };
      // The pictures of the decks did not come (a busy server): ask once more, the tiles stand on their type colour meanwhile.
      if (!Object.keys(this._archImages).length && !this._artAgain) {
        this._artAgain = true;
        setTimeout(() => api('/api/archetype-images').then(r => { this._archImages = r || {}; this._artIn(); }).catch(() => {}), 2500);
      }
      const earlier = done.length - shown.length;
      list.innerHTML = shown.map(tile).join('') +
        (earlier > 0 ? '<button type="button" class="btn btn-secondary btn-lg p5-earlier" id="winners-earlier" data-does="more">Show earlier events</button>' : '');
      list.hidden = !done.length;
      byId('winners-h').textContent = first ? first.top[0].name + ' won ' + eventCity(first.name) : 'No winners yet';
      const none = byId('winners-none');
      none.hidden = !waiting.length;
      none.innerHTML = waiting.map(e => '<span class="p5-quiet-line">' + escapeHtml(eventCity(e.name)) + (all ? ', ' + escapeHtml(divisionName(e.division)) : '') +
        ': ' + (e.partial ? 'no places yet' : 'no places recorded') + '. <a class="btn btn-link" href="/players?tournament=' + e.tournament_id + '" data-does="go" data-event="' + e.tournament_id + '"' +
        ' title="' + escapeHtml(this._checked(e.tournament_id)) + '">See the standings</a></span>').join('');
      const btn = byId('winners-earlier');
      if (btn) btn.onclick = () => { this._earlier = true; this._paintWinners(); };
      fadeInImages(list);
    },

    // ----- who you follow -----
    async _loadFollowed() {
      if (!MetaScope.follow.all().length) return;
      // The lookup asks in the scope the person chose: wait for it.
      await this._loadEvents().catch(() => {});
      await MetaScope.follow.load();
      this._followLanded();
    },
    _followLanded() {
      this._paintFollowed();
      MetaScope.follow.mark(byId('players-matches'));
    },
    // A follow changed. The row under the finger stays where it is.
    _followChanged() {
      const at = document.activeElement, inRows = at && at.closest && at.closest('#players-rows');
      const top = inRows ? at.getBoundingClientRect().top : 0;
      MetaScope.follow.paintStars();
      this._paintFollowed();
      if (inRows && at.isConnected) window.scrollBy(0, at.getBoundingClientRect().top - top);
      MetaScope.follow.load().then(() => this._followLanded());
    },
    // Up to five rows; a row goes to the latest finish of that person. One without a finish opens in place, so it can be unfollowed.
    _paintFollowed() {
      const box = byId('players-follow'), F = MetaScope.follow, list = F.all();
      box.hidden = !(this._bare() && list.length);
      const host = byId('follow-list'), more = byId('follow-more');
      if (box.hidden) { host.innerHTML = ''; return; }
      const ui = MetaScope.ui, shown = this._followAll ? list : list.slice(0, FOLLOW_SHOWN);
      byId('follow-h').textContent = list.length === 1 ? 'You follow 1 player' : 'You follow ' + list.length + ' players';
      host.innerHTML = shown.map(f => {
        const k = F.key(f), r = F._found.get(k);
        const name = '<span class="item-title">' + (f.c ? flagOf(f.c) + ' ' : '') + escapeHtml(f.n) + '</span>';
        if (r) {
          const place = r.final_standing == null ? '' : ordinal(r.final_standing);
          const deck = ui.isUnknown(r.deck_archetype) ? 'No list' : r.deck_archetype;
          const pic = r.card_hint ? deckArt(r.card_hint, r.card_image_url) : artOfDeck(this._archImages, r.deck_archetype);
          return '<a class="item row-m" href="/players/' + r.id + '" data-does="go" data-object="player:' + r.id + '"' + (ui.isUnknown(r.deck_archetype) ? ' data-type="colorless"' : ' data-art-colour="' + escapeHtml(r.deck_archetype) + '"') + '>' +
            '<span class="item-media art">' + pic + '</span>' +
            '<span class="item-content">' + name + '<span class="item-desc">' + escapeHtml(deck + ' \u00b7 ' + eventCity(r.tournament_name) + (r.partial ? ', so far' : '')) + '</span></span>' +
            '<span class="item-actions"><span class="row-num">' + place + '</span>' + _ROW_GO + '</span></a>';
        }
        const why = r === null ? (f.i ? 'This finish is no longer in the data' : 'No finish in the events picked') : 'Looking for the latest finish';
        return '<details class="row-m" data-object="player:' + escapeHtml(k) + '" data-type="colorless"><summary class="item" data-does="fold"><span class="item-media art"></span>' +
          '<span class="item-content">' + name + '<span class="item-desc">' + why + '</span></span><span class="item-actions">' + _ROW_CHEV + '</span></summary>' +
          '<div class="row-more">' + followTile({ name: f.n, country: f.c, division: f.d, id: f.i }, 'btn btn-secondary btn-lg btn-block') + '</div></details>';
      }).join('');
      fadeInImages(host);
      more.hidden = list.length <= FOLLOW_SHOWN;
      more.textContent = this._followAll ? 'Show fewer' : 'Show all ' + list.length;
    },

    // ----- one row per person -----
    // Same name and country fold, Masters only. Every other finish stands alone.
    _groups(rows) {
      const map = new Map();
      rows.forEach(r => {
        const c = String(r.country || '').toUpperCase();
        const key = r.division === 'masters' && c ? r.name + '|' + c : '#' + r.id;
        if (!map.has(key)) map.set(key, { key, name: r.name, c, rows: [] });
        map.get(key).rows.push(r);
      });
      return [...map.values()];
    },
    _renderPeople(all) {
      const ui = MetaScope.ui, groups = this._groups(all), shown = groups.slice(0, this.state.shown);
      this._paintWays(groups.length, shown.length);
      const folded = groups.length < all.length;
      // The server sends whole names, about 1,000 finishes at most.
      const capped = all.length >= 940;
      // Seniors and Juniors are never joined across events, so those rows are not people.
      const minors = all.some(r => r.division !== 'masters'), n = groups.length;
      byId('people-h').textContent = n === 1 ? '1 player found' : ui.num(n) + (minors && folded ? ' rows found' : ' players found');
      byId('people-count').textContent = '';
      this._why(ui.num(all.length) + (all.length === 1 ? ' finish' : ' finishes') + (folded ? ' in ' + ui.num(n) + (n === 1 ? ' row.' : ' rows.') : '.') +
        ' One line per player joins the finishes of the same name and country, Masters only.' + (minors ? ' Seniors and Juniors have one row per event.' : '') +
        (capped ? ' Type more of the name to find others.' : ''));
      this._paintRows(shown.map(g => {
        if (g.rows.length === 1) return this._rowHtml(g.rows[0]);
        const rows = g.rows.slice().sort((a, b) => String(b.tournament_date).localeCompare(String(a.tournament_date)) || b.tournament_id - a.tournament_id);
        const places = rows.filter(r => r.final_standing != null && !this._partial[r.tournament_id]).map(r => r.final_standing);
        const open = this._openPeople.has(g.key), first = rows[0];
        const best = places.length ? ordinal(Math.min(...places)) : '';
        const sub = ui.num(rows.length) + ' finishes' + (places.length ? ', best place' : ', no final place yet');
        const unknown = ui.isUnknown(first.deck_archetype);
        return '<li><details class="row-m person-row" data-id="g' + first.id + '" data-person="' + escapeHtml(g.key) + '" data-object="player:' + escapeHtml(g.key) + '"' +
          (unknown ? ' data-type="colorless"' : ' data-art-colour="' + escapeHtml(first.deck_archetype) + '"') + (open ? ' open' : '') + '>' +
          '<summary class="item" data-does="fold"><span class="item-media art">' + this._art(first) + '</span>' +
          '<span class="item-content"><span class="item-title">' + (g.c ? flagOf(g.c) + ' ' : '') + escapeHtml(g.name) + '</span><span class="item-desc">' + sub + '</span></span>' +
          '<span class="item-actions"><span class="row-num">' + best + '</span>' + _ROW_CHEV + '</span></summary>' +
          '<div class="row-more"><div class="item-group rows rows--flat p5-finishes">' + rows.map(r => this._finishRow(r)).join('') + '</div>' +
          followTile(first, 'btn btn-secondary btn-lg btn-block') + '</div></details></li>';
      }).join(''));
    },
    // One finish of a person inside the opened row: it goes to that player page.
    _finishRow(r) {
      const ui = MetaScope.ui, partial = !!this._partial[r.tournament_id];
      return '<a class="item row-m" href="/players/' + encodeURIComponent(r.id) + '" data-does="go">' +
        '<span class="item-content"><span class="item-title">' + escapeHtml(eventCity(r.tournament_name) + ', ' + dayMonth(r.tournament_date)) + '</span>' +
        '<span class="item-desc">' + escapeHtml(ui.isUnknown(r.deck_archetype) ? 'No list' : r.deck_archetype) + (partial ? ' \u00b7 partial results' : '') + '</span></span>' +
        '<span class="item-actions"><span class="row-num">' + (r.final_standing == null ? '\u2014' : ordinal(r.final_standing)) + '</span>' + _ROW_GO + '</span></a>';
    },
  });
  /* @end */

  /* @part player */
  // ---------- Player page: follow, the places either side, other events ----------
  Object.assign(MetaScope.playerDetail, {
    _initPeople() {
      const page = byId('player-page');
      page.addEventListener('click', e => {
        const star = e.target.closest('[data-follow]');
        if (star) MetaScope.follow.press(star);
        if (e.target.closest('#also-more')) {
          this._alsoAll = true;
          motion.size(byId('also-card'), () => this._paintAlso());
        }
      });
      document.addEventListener('md:follow', () => {
        MetaScope.follow.paintStars();
        MetaScope.follow.load().then(() => this._markFollowed());
      });
      document.addEventListener('md:followed', () => this._markFollowed());
    },
    _markFollowed() { MetaScope.follow.mark(byId('rounds-card')); },
    _paintPeople(p) {
      const id = byId('player-id-data').value;
      // Follow is the third tile of the player's own actions: its state stands in words.
      byId('player-follow-slot').outerHTML = followTile(Object.assign({}, p, { id })).replace('class="act-tile', 'id="player-follow-slot" class="act-tile');
      if (MetaScope.follow.all().length) MetaScope.follow.load().then(() => this._markFollowed());
      this._loadBeside(p, id);
    },
    async _loadBeside(p, id) {
      try {
        const data = await api('/api/players/' + id + '/events', { timeoutMs: 45000 });
        MetaScope.loads.done('player-beside');
        this._paintBeside(data);
        this._also = { data, p };
        this._paintAlso();
      } catch (e) {
        MetaScope.loads.fail('player-beside', e, { keep: true, retry: () => this._loadBeside(p, id) });
      }
    },
    // The place above and the place below in this event: two icon buttons at the right of the bar.
    _paintBeside(data) {
      const set = (el, r, word) => {
        // The first and the last place have no neighbour on that side: no button that does nothing.
        el.hidden = !r;
        if (!r) { el.removeAttribute('href'); return; }
        el.setAttribute('href', '/players/' + r.id); el.removeAttribute('aria-disabled');
        el.setAttribute('aria-label', word + ' player, ' + ordinal(r.final_standing) + ' ' + r.name); el.title = ordinal(r.final_standing) + ' ' + r.name;
      };
      set(byId('player-prev'), data.prev, 'Previous');
      set(byId('player-next'), data.next, 'Next');
    },
    // Finishes under the same name and country. The server sends Masters only,
    // and the page asks nothing more of a Junior or a Senior.
    _paintAlso() {
      if (!this._also) return;
      const { data, p } = this._also;
      const card = byId('also-card'), ui = MetaScope.ui, rows = p.division === 'masters' ? data.other || [] : [];
      card.hidden = !rows.length;
      if (!rows.length) return;
      byId('also-h').textContent = rows.length === 1 ? 'Same name at 1 other event' : 'Same name at ' + rows.length + ' other events';
      const shown = this._alsoAll ? rows : rows.slice(0, 5);
      byId('also-list').innerHTML = shown.map(r => {
        const place = r.final_standing == null ? '\u2014' : ordinal(r.final_standing);
        const unknown = ui.isUnknown(r.deck_archetype), deck = unknown ? 'No list' : r.deck_archetype;
        return '<a class="item row-m" href="/players/' + r.id + '" data-does="go" data-object="event:' + r.tournament_id + '"' + (unknown ? ' data-type="colorless"' : ' data-art-colour="' + escapeHtml(r.deck_archetype) + '"') + '>' +
          '<span class="item-media art">' + (unknown ? '' : artOfDeck(this._runArt || {}, r.deck_archetype)) + '</span>' +
          '<span class="item-content"><span class="item-title">' + escapeHtml(eventCity(r.tournament_name) + ', ' + dayMonth(r.tournament_date)) + '</span>' +
          '<span class="item-desc">' + escapeHtml(deck + ' \u00b7 ' + formatRecord(r)) + (r.partial ? ' \u00b7 so far' : '') + '</span></span>' +
          '<span class="item-actions"><span class="row-num">' + place + '</span>' + _ROW_GO + '</span></a>';
      }).join('');
      fadeInImages(byId('also-list'));
      const more = byId('also-more');
      more.hidden = rows.length <= 5 || !!this._alsoAll;
      more.textContent = 'Show all ' + rows.length;
    },
  });
  /* @end */

  /* @part compare */
  // ---------- Compare divisions ----------
  const _CMP_DIVS = ['masters', 'seniors', 'juniors'];
  const _CMP_VIEW_KEY = 'compare_view';
  const _CMP_TOPS = [12, 25, 40, 60, 0];                 // 0 is all
  const _CMP_NARROW = '(max-width: 999px)';              // same as page-compare.css
  const _CMP_NAMES = { masters: 'Masters', seniors: 'Seniors', juniors: 'Juniors' };
  // Larger than chance: z of 3, not 1.96, because about 100 decks are tested at
  // once and the largest gap is picked. A named deck is also 1.25 times as common.
  const _CMP_Z = 3, _CMP_MIN_PTS = 1, _CMP_MIN_EXPECTED = 5;
  const _CMP_SMALL = 300;                                // "Only 72 Juniors with a known deck."

  MetaScope.compare = {
    state: {
      rows: [], unknown: null, fieldSize: {}, sortKey: 'overall', sortDir: 1, topN: 12,
      hiddenDivs: new Set(), pair: 'masters-juniors', openRow: null, mode: 'family', mSort: 'spread', max: 0, my: 'masters', metric: 'share',
      full: false, extra: new Set(),
    },
    _SS_KEY: 'compare_hidden_divs',
    _MY_KEY: 'mdCompareMy',
    _skelIds: ['compare-m-body', 'compare-sentence', 'compare-cols3'],
    _gen: 0,
    _wide() { return window.matchMedia('(min-width: 1024px)').matches; },
    async init() {
      this._skel = this._skelIds.map(id => document.getElementById(id).innerHTML);
      this._initMine();
      this._restore();
      this._initMy();
      this._allDivisionsChip();
      this._wanted = (new URLSearchParams(window.location.search).get('archetype') || '').trim();
      // A new tournament (or scope) must refetch, not only change the label.
      await initDivisionTabs(() => { this._followScope(); return this.load(); });
      document.querySelectorAll('.div-toggle-pill').forEach(btn => btn.addEventListener('click', () => this._toggleDiv(btn)));
      this.applyDivVisibility();
      this._initPair();
      this._initList();
      this._initSheet();
      document.addEventListener('md:coverage', () => this._renderUnknown());
      document.addEventListener('md:mydeck', () => this._redraw());
      await this.load();
    },
    _initPair() {
      const host = document.getElementById('compare-pair');
      if (!host) return;
      this._paintPair();
      host.addEventListener('click', (e) => {
        const b = e.target.closest('[data-pair]');
        if (!b || b.dataset.pair === this.state.pair) return;
        this.state.pair = b.dataset.pair;
        this._paintPair();
        this._saveView();
        this._redraw();
      });
    },
    // My division: the reader's own. Remembered; at first the division of the scope.
    _initMy() {
      // The scope's division (the address, or the stored one) is my division; with all divisions, the one picked here last.
      let my = _CMP_DIVS.includes(getDivision()) ? getDivision() : '';
      try { my = my || localStorage.getItem(this._MY_KEY) || ''; } catch (_) {}
      this.state.my = _CMP_DIVS.includes(my) ? my : 'masters';
      const host = document.getElementById('compare-my');
      if (!host) return;
      this._paintMy();
      host.addEventListener('click', e => {
        const b = e.target.closest('[data-my]');
        if (b && b.dataset.my !== this.state.my) this._setMy(b.dataset.my);
      });
      const seg = document.getElementById('compare-metric');
      if (seg) seg.addEventListener('click', e => {
        const b = e.target.closest('[data-metric]');
        if (!b || b.dataset.metric === this.state.metric) return;
        this.state.metric = b.dataset.metric;
        this._paintMy();
        this._saveView();
        this._redraw();
      });
    },
    // One division for the whole app: picked here, it is the scope's division on every other page too (?division= and the stored one).
    _setMy(d) {
      this.state.my = d;
      try { localStorage.setItem(this._MY_KEY, d); } catch (_) {}
      if (getDivision() !== d) setDivision(d);
      this._paintMy();
      this._redraw();
    },
    // A division picked in the scope bar is the reader's division here too.
    _followScope() {
      const d = getDivision();
      if (_CMP_DIVS.includes(d) && d !== this.state.my) this._setMy(d);
    },
    _paintMy() {
      const paint = (sel, key, val) => document.querySelectorAll(sel).forEach(x => {
        const on = x.dataset[key] === val;
        x.classList.toggle('is-active', on);
        x.setAttribute('aria-pressed', String(on));
      });
      paint('#compare-my [data-my]', 'my', this.state.my);
      paint('#compare-metric [data-metric]', 'metric', this.state.metric);
      ['compare-my', 'compare-metric'].forEach(id => { const h = document.getElementById(id); if (h) motion.thumb(h); });
    },
    // A pair with a division that is switched off goes; the pair moves to the two left.
    // The pair is only a detail of two sorts now: it stands in the sheet, under them.
    _paintPair() {
      const shown = this._shown();
      if (shown.length === 2) this.state.pair = shown.join('-');
      document.querySelectorAll('#compare-pair [data-pair]').forEach(x => {
        const off = x.dataset.pair.split('-').some(d => this.state.hiddenDivs.has(d));
        const on = !off && x.dataset.pair === this.state.pair;
        x.hidden = off;
        x.classList.toggle('is-active', on);
        x.setAttribute('aria-pressed', String(on));
      });
      const host = document.getElementById('compare-pair');
      if (host) { host.parentNode.hidden = shown.length < 2; motion.thumb(host); }
    },
    _showAnswer(on) {
      document.getElementById('compare-answer').hidden = !on;
    },
    _toggleDiv(btn) {
      const div = btn.dataset.div, hidden = this.state.hiddenDivs;
      if (!hidden.has(div) && this._shown().length === 1) {
        motion.refuse(btn);
        toast('Keep at least one division');
        return;
      }
      if (hidden.has(div)) hidden.delete(div); else hidden.add(div);
      try { sessionStorage.setItem(this._SS_KEY, JSON.stringify([...hidden])); } catch (_) {}
      this.applyDivVisibility();
      this._paintPair();
      this._redraw();
    },
    _initList() {
      const input = document.getElementById('compare-search');
      if (input) input.addEventListener('input', () => this._redraw());
      const topSel = document.getElementById('compare-top-n');
      if (topSel) topSel.addEventListener('change', () => this._setTop(parseInt(topSel.value, 10)));
      document.querySelectorAll('[data-compare-mode]').forEach(seg => {
        seg.addEventListener('click', e => {
          const b = e.target.closest('[data-mode]');
          if (b && b.dataset.mode !== this.state.mode) this._setMode(b.dataset.mode);
        });
      });
      this._paintMode();
      const all = document.getElementById('compare-all');
      if (all) all.addEventListener('click', () => {
        // The first new row takes the focus: the button is gone, the reader goes on where it stood.
        const seen = document.querySelectorAll('#compare-m-body [data-arch]').length;
        this._setTop(0);
        const row = document.querySelectorAll('#compare-m-body [data-arch]')[seen];
        if (row) row.focus({ preventScroll: true });
      });
    },
    _initSheet() {
      const open = document.getElementById('compare-view');
      if (open) open.addEventListener('click', () => MetaScope.sheet.open('compare-view-sheet', open));
      const help = document.getElementById('compare-help');
      if (help) help.addEventListener('click', () => MetaScope.sheet.open('compare-help-sheet', help));
      document.querySelector('.cmp-pg').addEventListener('click', e => {
        const b = e.target.closest('button[data-arch]');
        if (b) this._openDeck(b.dataset.arch, b);
      });
      const sheet = document.getElementById('compare-view-sheet');
      if (!sheet) return;
      sheet.addEventListener('click', e => {
        const sort = e.target.closest('[data-sortopt]');
        if (sort) { this.state.mSort = sort.dataset.sortopt; this._saveView(); this.render(); }
      });
    },
    _setTop(n) {
      if (_CMP_TOPS.indexOf(n) < 0) return;
      this.state.topN = n;
      this.state.full = false;
      this.state.extra.clear();
      this._saveView();
      this.render();
    },
    _setMode(mode) {
      this.state.mode = mode;
      this.state.openRow = null;
      this.state.extra.clear();
      this._paintMode();
      this._saveView();
      this.load();
    },
    _paintMode() {
      document.querySelectorAll('[data-compare-mode] .seg-btn').forEach(b => {
        b.classList.toggle('is-active', b.dataset.mode === this.state.mode);
        b.setAttribute('aria-pressed', String(b.dataset.mode === this.state.mode));
      });
    },
    _restore() {
      try {
        const saved = JSON.parse(sessionStorage.getItem(this._SS_KEY) || '[]');
        const off = (Array.isArray(saved) ? saved : []).filter(d => _CMP_DIVS.includes(d));
        this.state.hiddenDivs = new Set(off.length < 3 ? off : []);
      } catch (_) { this.state.hiddenDivs = new Set(); }
      try {
        const v = JSON.parse(sessionStorage.getItem(_CMP_VIEW_KEY)) || {};
        if (v.mode === 'family' || v.mode === 'variant') this.state.mode = v.mode;
        if (['masters-juniors', 'masters-seniors', 'seniors-juniors'].includes(v.pair)) this.state.pair = v.pair;
        if (_CMP_TOPS.indexOf(v.topN) >= 0) this.state.topN = v.topN;
        if (v.mSort) this.state.mSort = v.mSort;
        if (v.metric === 'share' || v.metric === 'win') this.state.metric = v.metric;
      } catch (_) { /* defaults */ }
    },
    _saveView() {
      const s = this.state;
      try { sessionStorage.setItem(_CMP_VIEW_KEY, JSON.stringify({ mode: s.mode, pair: s.pair, topN: s.topN, mSort: s.mSort, metric: s.metric })); } catch (_) {}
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
    _shown() { return _CMP_DIVS.filter(d => !this.state.hiddenDivs.has(d)); },
    // The two divisions compared, or null when only one is on.
    _pair() { return this._shown().length < 2 ? null : this.state.pair.split('-'); },
    applyDivVisibility() {
      _CMP_DIVS.forEach(div => {
        const hidden = this.state.hiddenDivs.has(div);
        const pill = document.querySelector('.div-toggle-pill[data-div="' + div + '"]');
        if (pill) { pill.classList.toggle('active', !hidden); pill.setAttribute('aria-checked', String(!hidden)); }
      });
    },
    _message(html) {
      document.getElementById('compare-m-body').innerHTML = html ? '<div class="p3-none cmp-none">' + html + '</div>' : '';
    },
    // The rows the page ships with are the skeleton: one shape, written once.
    _skeleton() {
      if (!this._skel) return;
      this._skelIds.forEach((id, i) => { document.getElementById(id).innerHTML = this._skel[i]; });
      document.getElementById('compare-sub').textContent = '';
      document.getElementById('compare-mine').hidden = true;
      this._showAnswer(true);
    },
    async load(retry) {
      const gen = ++this._gen;
      const ui = MetaScope.ui, loads = MetaScope.loads, signal = batch('compare');
      const blocks = ['#compare-answer', '#compare-m-body', '#compare-unknown'];
      const mode = this.state.mode, st = MetaScope.state, scope = [st.last6w].concat(Array.from(st.tournamentIds)).join('|');
      loads.forget('compare-mode');
      if (!retry) {
        const failed = loads.has('compare');
        loads.forget('compare');
        if (this.state.rows.length) ui.stale(blocks, true);
        else if (failed || !document.querySelector('#compare-m-body .skeleton')) this._skeleton();
        if (!this.state.rows.length) document.getElementById('compare-card').classList.remove('is-empty');
      }
      loads.start('compare');
      try {
        // Every deck, once: the answer, the search and "Show top" work from these.
        const data = await api('/api/compare-divisions?top_n=200' +
          (this.state.mode === 'family' ? '&merge=family' : ''), { timeoutMs: 45000, signal });
        if (gen !== this._gen) return;
        loads.done('compare');
        this._was = { mode, scope };
        const all = (data && data.rows) || [];
        this.state.rows = all.filter(r => !ui.isUnknown(r.archetype));
        this.state.unknown = all.find(r => /^unknown$/i.test(r.archetype)) || null;
        this.state.fieldSize = (data && data.field_size) || {};
        this.state.max = 0;
        this.state.rows.forEach(r => _CMP_DIVS.forEach(d => {
          this.state.max = Math.max(this.state.max, this._dv(r, d).usage_share || 0);
        }));
        ui.land(blocks);
        const arrived = this._wanted && this.state.rows.length ? this._arrive() : null;
        // A link that names one version lands on the Versions view.
        if (arrived === false) return this.load();
        this.render();
        if (arrived) this._reveal(arrived);
      } catch (e) {
        if (gen !== this._gen) return;
        ui.stale(blocks, false);
        // Only the grouping changed and there is no connection: the rows stay, the
        // switch goes back, and the pressed one opens when the network returns.
        const was = this._was;
        if (e.isNetwork && was && was.scope === scope && was.mode !== mode && this.state.rows.length) {
          loads.done('compare');
          this.state.mode = was.mode; this._paintMode(); this._saveView();
          document.querySelectorAll('[data-compare-mode]').forEach(x => motion.refuse(x));
          loads.opensLater('compare-mode', mode, e, () => this._setMode(mode));
          return;
        }
        this.state.rows = [];
        this._message('');
        document.getElementById('compare-card').classList.add('is-empty');
        this._showAnswer(false);
        document.getElementById('compare-unknown').innerHTML = '';
        loads.fail('compare', e, { what: 'the comparison', hosts: ['#compare-m-body'], retry: () => this.load(true) });
      }
    },
    // From a deck page: the full list with that deck open. Answers its key, false
    // when the other grouping has to be loaded for it, null when there is no such deck.
    _arrive() {
      const want = this._wanted.toLowerCase(), has = s => String(s || '').toLowerCase() === want;
      const hit = this.state.rows.find(r => has(r.archetype)) || this.state.rows.find(r => has(r.display_name)) ||
        this.state.rows.find(r => (r.versions || []).some(has));
      if (!hit && !this._switched) {
        this._switched = true;
        this.state.mode = this.state.mode === 'family' ? 'variant' : 'family';
        this._paintMode();
        return false;
      }
      this._wanted = '';
      if (!hit) return null;
      this.state.full = true;
      this.state.openRow = hit.archetype;
      return hit.archetype;
    },
    // Scrolls to a deck in the list and tints it.
    _reveal(arch) {
      const el = Array.from(document.querySelectorAll('#compare-m-body [data-arch]')).find(x => x.dataset.arch === arch);
      if (!el) return;
      el.scrollIntoView({ block: 'center', behavior: motion.still() ? 'auto' : 'smooth' });
      motion.tint(el);
      this._openDeck(arch, el);
    },
    _dv(row, div) { return (row.divisions || {})[div] || {}; },
    _players(dv) { return dv.players != null ? dv.players : (dv.player_count || 0); },
    _use(r, d) { return this._dv(r, d).usage_share || 0; },
    _matches(r, q) {
      const has = s => String(s || '').toLowerCase().includes(q);
      return has(r.archetype) || has(r.display_name) || (r.versions || []).some(has);
    },
    _name(r) { return MetaScope.ui.deckName(r) + MetaScope.ui.plainTag(r, this.state.rows); },
    // The pinned deck; in Families the family that holds the pinned version.
    _mine() {
      return MetaScope.ui.myDeck.row(this.state.rows);
    },

    // ---- The numbers behind the words. n is every player with a named deck in a
    // division: field_size also counts those without a list and is too large.
    _count(r, d) { return this._dv(r, d).player_count || 0; },
    _sizes() {
      const n = {};
      _CMP_DIVS.forEach(d => { n[d] = this.state.rows.reduce((s, r) => s + this._count(r, d), 0); });
      return n;
    },
    // Is x1 of n1 clearly apart from x2 of n2? Larger than chance, at least a point, and enough players expected.
    _clear(x1, n1, x2, n2) {
      if (!n1 || !n2) return false;
      const p1 = x1 / n1, p2 = x2 / n2, q = (x1 + x2) / (n1 + n2), se = Math.sqrt(q * (1 - q) * (1 / n1 + 1 / n2));
      return se > 0 && Math.abs(p1 - p2) / se >= _CMP_Z && Math.abs(p1 - p2) * 100 >= _CMP_MIN_PTS - 1e-9 && Math.min(n1, n2) * q >= _CMP_MIN_EXPECTED;
    },
    // One deck in two divisions: who plays it more, by how many points, by which factor, and whether that is clear.
    _two(r, a, b) {
      const n = this._nOf, sa = this._use(r, a), sb = this._use(r, b), hi = sa >= sb ? a : b, lo = hi === a ? b : a;
      const shi = Math.max(sa, sb), slo = Math.min(sa, sb);
      return { row: r, hi, lo, shi, slo, pts: shi - slo, f: slo > 0 ? shi / slo : Infinity,
        clear: this._clear(this._count(r, a), n[a], this._count(r, b), n[b]) };
    },
    // One deck in every shown division: the division that plays it most against the one that plays it least.
    _span(r) {
      const shown = this._shown();
      if (shown.length < 2) return null;
      const by = shown.slice().sort((x, y) => this._use(r, y) - this._use(r, x));
      return this._two(r, by[0], by[by.length - 1]);
    },
    // +1: clearly more common in this division than in the other shown ones together; -1: clearly less.
    _apart(r, d) {
      const others = this._shown().filter(x => x !== d), n = this._nOf;
      if (!others.length || this.state.hiddenDivs.has(d)) return 0;
      const n2 = others.reduce((s, x) => s + n[x], 0), x1 = this._count(r, d), x2 = others.reduce((s, x) => s + this._count(r, x), 0);
      if (!this._clear(x1, n[d], x2, n2)) return 0;
      const p1 = x1 / n[d], p2 = x2 / n2, f = Math.max(p1, p2) / (Math.min(p1, p2) || 1e-9);
      return f < 1.25 ? 0 : p1 > p2 ? 1 : -1;
    },
    // A plain factor, in words: "almost twice as common in Masters as in Juniors".
    _factor(t) {
      const H = _CMP_NAMES[t.hi], L = _CMP_NAMES[t.lo], f = t.f;
      if (!(t.slo > 0)) return 'played in ' + H + ', not in ' + L;
      if (f < 1.1) return 'about as common in ' + H + ' as in ' + L;
      if (f < 1.4) return (f < 1.2 ? 'a little' : f < 1.3 ? 'about a quarter' : 'about a third') + ' more common in ' + H + ' than in ' + L;
      const times = f < 1.7 ? 'about one and a half times' : f < 1.9 ? 'almost twice' : f < 2.25 ? 'twice' : f < 2.75 ? 'more than twice'
        : f < 3.5 ? 'about three times' : f < 4.5 ? 'about four times' : 'about ' + Math.round(f) + ' times';
      return times + ' as common in ' + H + ' as in ' + L;
    },
    // The same factor, short, for a tile: "1.9 times as common in Masters as in Juniors".
    _times(t) {
      const H = _CMP_NAMES[t.hi], L = _CMP_NAMES[t.lo], f = t.f;
      if (!(t.slo > 0)) return 'played in ' + H + ', not in ' + L;
      if (f < 1.05) return 'about the same in ' + H + ' and ' + L;
      const n = f >= 9.5 ? String(Math.round(f)) : f.toFixed(1).replace(/\.0$/, '');
      return (n === '2' ? 'twice' : n + ' times') + ' as common in ' + H + ' as in ' + L;
    },
    _known(div, sum) {
      const all = this.state.fieldSize[div], none = this.state.unknown ? this._dv(this.state.unknown, div).player_count || 0 : 0;
      return all ? all - none : sum;
    },
    // The sentence: the clearest difference between my division and the others. A factor of one and a half
    // or more comes first (a plain factor says it well, and advice made for one division then does not fit
    // the other); among those the most points of share. Else the largest clear gap; else the plain truth.
    _lead() {
      const shown = this._shown(), my = shown.includes(this.state.my) ? this.state.my : null;
      const pairs = [];
      shown.forEach((a, i) => shown.slice(i + 1).forEach(b => { if (!my || a === my || b === my) pairs.push([a, b]); }));
      const all = [];
      pairs.forEach(([a, b]) => this.state.rows.forEach(r => { const t = this._two(r, a, b); if (t.clear) all.push(t); }));
      const big = all.filter(t => t.f >= 1.5).sort((x, y) => y.pts - x.pts)[0];
      return big || all.sort((x, y) => y.pts - x.pts)[0] || null;
    },
    _renderAnswer() {
      const sentence = document.getElementById('compare-sentence'), sub = document.getElementById('compare-sub'), mineEl = document.getElementById('compare-mine');
      const shown = this._shown(), n = this._nOf, N = _CMP_NAMES;
      const lead = shown.length > 1 ? this._lead() : null;
      let text, more = '';
      if (shown.length < 2) text = 'Turn on two divisions to compare';
      else if (lead) {
        text = escapeHtml(this._name(lead.row).replace(/, no partner$/, ' with no partner') + ' is ' + this._factor(lead));
        more = lead.shi.toFixed(1) + '% of ' + N[lead.hi] + ' play it, ' + lead.slo.toFixed(1) + '% of ' + N[lead.lo] + '.';
      } else {
        const small = shown.slice().sort((a, b) => n[a] - n[b])[0], empty = shown.find(d => !n[d]);
        text = empty ? 'No ' + N[empty] + ' lists yet' : this._known(small, n[small]) < _CMP_SMALL ? 'Too few ' + N[small] + ' to compare yet'
          : shown.map(d => N[d]).join(shown.length > 2 ? ', ' : ' and ').replace(/, ([^,]*)$/, ' and $1') + ' play much the same';
      }
      // The deck that leads every division is said once, in words.
      const tops = shown.map(d => this._top(d, 1)[0]).filter(Boolean);
      if (shown.length > 1 && tops.length === shown.length && tops.every(r => r === tops[0]) && (!lead || lead.row !== tops[0])) {
        more += (more ? ' ' : '') + this._name(tops[0]) + ' is the most played deck in ' + (shown.length > 2 ? 'all three' : 'both') + '.';
      }
      if (sentence.innerHTML !== text) motion.size(sentence, () => { sentence.innerHTML = text; });
      sub.textContent = more;
      sub.hidden = !more;
      // My deck, when pinned: its share in each division, in one line.
      const mine = this._mine();
      const line = mine && shown.length > 1 && (!lead || lead.row !== mine)
        ? 'My deck, ' + this._name(mine) + ': ' + shown.map(d => this._use(mine, d).toFixed(1) + '% of ' + N[d]).join(', ') : '';
      mineEl.textContent = line;
      mineEl.hidden = !line;
      this._renderCols();
    },
    // ---- The three divisions, side by side as equals: players, the five most played decks, what is special there.
    _top(d, k) {
      return this.state.rows.filter(r => this._count(r, d) > 0).sort((a, b) => this._use(b, d) - this._use(a, d)).slice(0, k);
    },
    // "Is there enough data to trust it?" in words: how far a share of 5% can be off (95 in 100 times).
    _trust(d) {
      const n = this._nOf[d];
      if (!n) return 'No lists yet';
      if (this._known(d, n) < _CMP_SMALL) return 'Too few players to compare yet';
      const m = 196 * Math.sqrt(0.05 * 0.95 / n);
      return m < 0.5 ? 'Enough players for every deck here' : 'Shares can be off by about ' + (Math.round(m * 2) / 2) + (Math.round(m * 2) === 2 ? ' point' : ' points');
    },
    _artHtml(r, name, lazy) {
      return r.card_hint ? '<img class="arch-thumb arch-thumb-ph face-img" width="245" height="342" alt=""' + (lazy ? ' loading="lazy"' : '') + cardImageAttrs(r.card_hint, r.card_image_url) + '>'
        : '<span class="art-name">' + escapeHtml(name) + '</span>';
    },
    _renderCols() {
      const host = document.getElementById('compare-cols3'), shown = this._shown(), N = _CMP_NAMES, ui = MetaScope.ui;
      const tops = {};
      shown.forEach(d => { tops[d] = this._top(d, 5); });
      const max = Math.max.apply(null, [1].concat(shown.map(d => tops[d][0] ? this._use(tops[d][0], d) : 0)));
      const inTop = new Set([].concat.apply([], shown.map(d => tops[d])));
      const html = shown.map(d => {
        const my = d === this.state.my, all = this.state.fieldSize[d] || this._nOf[d];
        const decks = tops[d].map((r, i) => {
          const name = this._name(r), v = this._use(r, d), more = this._apart(r, d) > 0;
          const bar = '<span class="cmp-b cmp-b--one is-' + d + '"><span class="cmp-b-track"><span class="cmp-b-in"><i style="width:' + (v / max * 100).toFixed(1) + '%"></i><b>' + v.toFixed(1) + '%</b></span></span></span>';
          const say = escapeHtml(name + ', ' + v.toFixed(1) + '% of ' + N[d] + ', ' + ['most played', 'second', 'third', 'fourth', 'fifth'][i] + (more ? ', more in ' + N[d] + ' than elsewhere' : ''));
          const mark = more ? '<span class="badge badge-sm cmp-more">More in ' + N[d] + '</span>' : '';
          const line = cls => '<span class="cmp-nameline"><span class="' + cls + '">' + escapeHtml(name) + '</span>' + mark + '</span>';
          const at = ' data-does="over" aria-haspopup="dialog" data-arch="' + escapeHtml(r.archetype) + '" data-art-colour="' + escapeHtml(r.archetype) + '" aria-label="' + say + '"';
          if (i === 0) return '<li><button type="button" class="tile lit cmp-lead"' + at + '><span class="art">' + this._artHtml(r, name) + '</span><span class="tile-text">' +
            '<span class="tile-name"><span class="t-clip">' + escapeHtml(name) + '</span><i class="row-chev row-chev--go" aria-hidden="true"></i>' + mark + '</span>' + bar + '</span></button></li>';
          return '<li><button type="button" class="item row-m cmp-deck"' + at + '><span class="item-media art">' + this._artHtml(r, name, true) + '</span>' +
            '<span class="item-content">' + line('item-title') + bar + '</span>' +
            '<span class="item-actions"><i class="row-chev row-chev--go" aria-hidden="true"></i></span></button></li>';
        }).join('');
        // Common elsewhere, clearly less here: advice made for another division does not fit.
        const less = Array.from(inTop).filter(r => !tops[d].includes(r) && this._apart(r, d) < 0).slice(0, 3).map(r => this._name(r));
        return '<section class="cmp-col is-' + d + (my ? ' is-my' : '') + '" data-div="' + d + '" aria-label="' + N[d] + '">' +
          '<header class="cmp-col-head"><h3 class="cmp-col-name"><i class="cmp-dot" aria-hidden="true"></i>' + N[d] + (my ? '<span class="t-label cmp-mine-word">My division</span>' : '') + '</h3>' +
          '<p class="t-label">' + ui.num(all) + ' players</p><p class="t-label cmp-trust">' + this._trust(d) + '</p></header>' +
          (decks ? '<ol class="cmp-top">' + decks + '</ol>' : '') +
          '<p class="t-label cmp-less">' + (less.length ? 'Less here than elsewhere: ' + escapeHtml(less.join(', ')) : '') + '</p></section>';
      }).join('');
      host.dataset.n = String(shown.length);
      motion.swap(host, () => { host.innerHTML = html; fadeInImages(host); if (window.MetaArt && MetaArt.scan) MetaArt.scan(host); }, '.cmp-col', 'data-div');
    },
    // ---- The list: one order for the phone, the column heads for the table.
    _sortValue(row, key) {
      const overall = row.overall || {};
      if (key === 'overall')       return overall.usage_share || 0;
      if (key === 'overall_wr')    return MetaScope.ui.noGames(overall) ? -Infinity : overall.win_rate;
      if (key === 'spread')        return row.spread || 0;
      if (key === 'wr_spread')     { const t = this._winSpan(row); return t.ok.length < 2 ? -Infinity : t.pts; }
      if (key === 'spread_pts')    return this._diff(row) != null ? this._diff(row) : 0;
      if (key === 'gap')           return Math.abs(this._diff(row) || 0);
      if (key === 'archetype')     return MetaScope.ui.deckName(row).toLowerCase();
      const [div, field] = key.split('_');
      const dv = this._dv(row, div);
      if (!field)       return dv.usage_share || 0;
      if (field === 'wr')   return MetaScope.ui.noGames(dv) ? -Infinity : dv.win_rate;
      if (field === 'lift') return dv.lift != null ? dv.lift : -Infinity;
      return 0;
    },
    // First division of the pair minus the second, in points.
    _diff(r) {
      const pair = this._pair();
      return pair ? Math.round((this._use(r, pair[0]) - this._use(r, pair[1])) * 10) / 10 : null;
    },
    _sortRows(rows, key, dir) {
      return rows.slice().sort((a, b) => {
        const av = this._sortValue(a, key);
        const bv = this._sortValue(b, key);
        if (key === 'archetype') return dir * bv.localeCompare(av);
        return dir * ((bv === -Infinity ? -1e9 : (bv || 0)) - (av === -Infinity ? -1e9 : (av || 0)));
      });
    },
    // The rows of the list in one order: what "Show top" keeps, plus my deck first,
    // plus any deck asked for. A search looks through all of them.
    _list(key, dir) {
      const s = this.state, all = s.rows;
      let ordered, few = new Set();
      if (/_wr$/.test(key)) {
        // Rates from small samples never lead: they follow, most played first.
        const div = key.split('_')[0];
        const boxed = all.map(row => {
          const d = div === 'overall' ? row.overall || {} : this._dv(row, div);
          return { row, player_count: d.player_count || 0, games: d.games || 0 };
        });
        const split = MetaScope.ui.rankSplit(boxed);
        few = new Set(split.few.map(x => x.row));
        ordered = this._sortRows(split.ranked.map(x => x.row), key, dir).concat(split.few.map(x => x.row));
      } else ordered = this._sortRows(all, key, dir);
      // A to Z is an order, not a measure: "top" still means the most played.
      const byName = key === 'archetype';
      const rankOf = new Map((byName ? this._sortRows(all, 'overall', 1) : ordered).map((r, i) => [r, i + 1]));
      const q = ((document.getElementById('compare-search') || {}).value || '').trim().toLowerCase();
      const mine = this._mine();
      const top = s.full || !s.topN ? Infinity : s.topN;
      let rows = q ? ordered.filter(r => this._matches(r, q))
        : ordered.filter(r => r === mine || rankOf.get(r) <= top || s.extra.has(r.archetype));
      if (mine && rows.includes(mine)) rows = [mine].concat(rows.filter(r => r !== mine));
      const place = r => {
        const n = rankOf.get(r);
        if (!q && (n <= top || r === mine)) return '';
        if (few.has(r)) return 'not ranked';
        const t = n % 100 > 10 && n % 100 < 14 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th';
        return n + t + ' of ' + all.length;
      };
      return { rows, few, mine, place, q };
    },
    // A control pressed before the numbers are in leaves the grey shapes alone.
    _redraw() { if (this.state.rows.length || this.state.unknown) this.render(); },
    _renderUnknown() {
      const host = document.getElementById('compare-unknown');
      if (!host) return;
      const cov = MetaScope.state.coverage || {};
      const n = this.state.unknown ? (this.state.unknown.overall || {}).player_count : cov.missing_players;
      host.innerHTML = n ? '<a class="item row-m" data-does="go" href="/decks/Unknown"><span class="item-content"><span class="item-title">' + MetaScope.ui.num(n) + ' players without a published list</span><span class="item-desc">Not ranked' + escapeHtml(MetaScope.ui.unlistedWhere(n)) + '</span></span><span class="item-actions"><i class="row-chev row-chev--go" aria-hidden="true"></i></span></a>' : '';
    },
    // The sort the sheet shows as picked, as a key of _sortValue.
    _sortKey() {
      const k = this.state.mSort, pair = this._pair();
      if (k === 'spread' && this.state.metric === 'win') return 'wr_spread';
      return (k === 'gap' || k === 'spread_pts') && !pair ? 'overall' : k;
    },
    render() {
      const s = this.state;
      this._renderUnknown();
      document.getElementById('compare-card').classList.toggle('is-empty', !s.rows.length);
      this._showAnswer(!!s.rows.length);
      const head = document.getElementById('compare-list-sub'), cols = null, more = document.getElementById('compare-all');
      if (!s.rows.length) {
        head.textContent = 'No decks match'; if (cols) cols.hidden = true; more.hidden = true;
        this._message(s.unknown ? MetaScope.ui.unpublishedState()
          : '<div class="empty" role="status"><div class="empty-content"><p class="empty-title">No lists yet</p><p class="empty-desc">Pick more events.</p></div></div>');
        return;
      }
      this._nOf = this._sizes();
      this._renderAnswer();
      this._paintList();
      const key = this._sortKey();
      const list = this._list(key, key === 'archetype' ? -1 : 1);
      const input = document.getElementById('compare-search');
      const cut = !list.q && !s.full && s.topN && s.topN < s.rows.length;
      more.hidden = !cut;
      more.textContent = 'Show all ' + s.rows.length + ' decks';
      // The heading says how many, and of what (study/copy.json, compare.list).
      const n = list.rows.length;
      head.textContent = !n ? 'No decks match' : list.q ? n + (n === 1 ? ' deck matches' : ' decks match')
        : !cut ? n + ' decks in all three divisions'
        : key === 'overall' ? 'The ' + s.topN + ' most played, by division'
        : key === 'spread' || key === 'wr_spread' ? 'The ' + s.topN + ' largest differences in ' + (key === 'spread' ? 'share' : 'win rate')
        : key === 'gap' ? 'The ' + s.topN + ' largest gaps between ' + this._pair().map(d => _CMP_NAMES[d]).join(' and ') : 'The first ' + s.topN + ' by ' + this._sortWord.toLowerCase().replace(/masters|seniors|juniors/g, w => _CMP_NAMES[w]);
      if (n) head.textContent += s.metric === 'win' ? '. Bars start at 50%: right wins more, left wins less' : '. Each deck on its own scale, from zero';
      if (!n) {
        this._message('<div class="empty" role="status"><div class="empty-content"><p class="empty-title">No deck matches ' + escapeHtml(input.value.trim()) + '</p></div>' +
          '<div class="empty-foot"><button type="button" class="btn btn-primary btn-lg" data-does="commit" data-cmp-clear>Clear search</button></div></div>');
        document.querySelectorAll('[data-cmp-clear]').forEach(b => b.addEventListener('click', () => { input.value = ''; this.render(); }));
        return;
      }
      this._renderRows(list);
    },
    // The button under the heading opens the sheet; the line under it says what is on.
    _paintList() {
      const s = this.state, pair = this._pair(), shown = this._shown(), N = _CMP_NAMES;
      const opts = [shown.length > 1 && ['spread', 'Biggest difference'], ['overall', 'Most played'], pair && ['gap', 'Biggest gap between ' + N[pair[0]] + ' and ' + N[pair[1]]],
        pair && ['spread_pts', 'More in ' + N[pair[0]] + ' than in ' + N[pair[1]] + ' first']]
        .concat(shown.map(d => [d, 'Most played by ' + N[d]]))
        .concat([['overall_wr', 'Win rate, all divisions']]).concat(shown.map(d => [d + '_wr', N[d] + ' win rate']))
        .concat(shown.map(d => [d + '_lift', N[d] + ' against all divisions'])).concat([['archetype', 'Name']]).filter(Boolean);
      if (!opts.some(o => o[0] === s.mSort)) s.mSort = pair ? 'spread' : 'overall';
      const host = document.getElementById('compare-m-sort');
      const had = host.contains(document.activeElement);
      host.innerHTML = opts.map(o => '<button type="button" class="menu-item cmp-sortopt" role="menuitemradio" data-does="sort" data-sortopt="' + o[0] +
        '" aria-checked="' + (o[0] === s.mSort) + '"><span><span>' + o[1] + '</span>' + MetaScope.icon('check', 20).replace('<svg ', '<svg class="menu-check" ') + '</span></button>').join('');
      if (had) host.querySelector('[aria-checked="true"]').focus({ preventScroll: true });
      const top = s.full ? 0 : s.topN;
      this._sortWord = opts.find(o => o[0] === s.mSort)[1];
      // The button says how much is on beside the sort: Versions, a division switched off.
      const on = (s.mode === 'variant' ? 1 : 0) + (3 - shown.length);
      const word = document.querySelector('#compare-view > span');
      if (word) word.textContent = on ? 'Sort and show, ' + on + ' on' : 'Sort and show';
      document.getElementById('compare-top-n').value = String(top);
    },

    // ---- Three thick bars a deck: the division's name at the start, the value at the end of its own bar.
    // Share: the three bars of a deck share that deck's scale and start at zero, so a bar twice as long is a deck
    // twice as common. (One scale for the whole page would leave every deck but the most played with bars a few
    // pixels long.) Win rate: the bars start at the 50% line; 15 points fill a half.
    _barsHtml(r, metric) {
      const shown = this._shown(), ui = MetaScope.ui, my = this.state.my;
      const row = (d, inner, few) => '<span class="cmp-b is-' + d + (d === my ? ' is-my' : '') + (few ? ' is-few' : '') + '"><span class="cmp-b-name">' + _CMP_NAMES[d] +
        '</span><span class="cmp-b-track"><span class="cmp-b-in">' + inner + '</span></span></span>';
      if (metric === 'win') {
        return '<span class="cmp-bars cmp-bars--win">' + shown.map(d => {
          const dv = this._dv(r, d);
          if (ui.noGames(dv)) return row(d, '<b>no games</b>', true);
          const v = dv.win_rate;
          if (this._players(dv) < ui.FEW_PLAYERS) return row(d, '<b>' + v.toFixed(1) + '%, few players</b>', true);
          const w = Math.min(50, Math.abs(v - 50) / 15 * 50);
          return row(d, '<i style="left:' + (v >= 50 ? 50 : 50 - w).toFixed(1) + '%;width:' + w.toFixed(1) + '%"></i><b style="left:' + (v >= 50 ? 50 + w : 50).toFixed(1) + '%">' + v.toFixed(1) + '%</b>');
        }).join('') + '</span>';
      }
      const max = Math.max.apply(null, shown.map(d => this._use(r, d))) || 1;
      return '<span class="cmp-bars">' + shown.map(d => {
        const v = this._use(r, d);
        return row(d, '<i style="width:' + (v / max * 100).toFixed(1) + '%"></i><b>' + v.toFixed(1) + '%</b>');
      }).join('') + '</span>';
    },
    // What the three bars say, in words; a difference that may be chance says so, with the small sample named.
    _shareWords(r) {
      const t = this._span(r), N = _CMP_NAMES;
      if (!t) return '';
      const cap = w => w.charAt(0).toUpperCase() + w.slice(1);
      if (t.pts < 0.45) return 'Much the same in ' + (this._shown().length > 2 ? 'all three' : 'both');
      if (t.clear) return cap(this._times(t));
      const few = this._shown().slice().sort((a, b) => this._count(r, a) - this._count(r, b))[0], c = this._count(r, few);
      return 'May be chance: ' + (c ? 'only ' + MetaScope.ui.num(c) + ' ' + N[few] + (c === 1 ? ' plays it' : ' play it') : 'no ' + N[few] + ' play it');
    },
    // Win rate: the best division against the worst, among those with enough players.
    _winSpan(r) {
      const ui = MetaScope.ui;
      const ok = this._shown().filter(d => { const dv = this._dv(r, d); return !ui.noGames(dv) && this._players(dv) >= ui.FEW_PLAYERS; });
      if (ok.length < 2) return { ok };
      const by = ok.slice().sort((a, b) => this._dv(r, b).win_rate - this._dv(r, a).win_rate), hi = by[0], lo = by[by.length - 1];
      const a = this._dv(r, hi), b = this._dv(r, lo), g1 = a.games || 0, g2 = b.games || 0;
      const q = (a.win_rate * g1 + b.win_rate * g2) / ((g1 + g2) || 1) / 100, se = Math.sqrt(q * (1 - q) * (1 / (g1 || 1) + 1 / (g2 || 1)));
      const pts = a.win_rate - b.win_rate;
      return { ok, hi, lo, pts, clear: se > 0 && pts / 100 / se >= _CMP_Z };
    },
    _winWords(r) {
      const t = this._winSpan(r), N = _CMP_NAMES;
      if (t.ok.length < 2) return t.ok.length ? 'Too few players outside ' + N[t.ok[0]] + ' to compare' : 'Too few players to compare';
      if (t.pts < 1) return 'Wins about the same in ' + (t.ok.length > 2 ? 'all three' : 'both');
      return t.clear ? N[t.hi] + ' win ' + t.pts.toFixed(1) + ' points more than ' + N[t.lo] : 'May be chance: ' + N[t.hi] + ' ' + t.pts.toFixed(1) + ' points over ' + N[t.lo];
    },
    _winHtml(dv) {
      if (MetaScope.ui.noGames(dv)) return '\u2014';
      const few = this._players(dv) < MetaScope.ui.FEW_PLAYERS;
      const cls = few ? 'wr-few' : dv.win_rate >= 55 ? 'wr-good' : dv.win_rate <= 45 ? 'wr-bad' : '';
      return '<span class="' + cls + '">' + dv.win_rate.toFixed(1) + '%</span>';
    },
    _day2(v) {
      if (v == null) return '\u2014';
      return v > 0 && v < 1 ? 'under 1%' : v.toFixed(0) + '%';
    },

    // A deck's sheet: every division with players, share, win rate and Day 2, its share against all divisions,
    // and the way on to the deck's page in that division (best lists, matchups). Then all divisions.
    _deckHtml(r) {
      const ui = MetaScope.ui, overall = r.overall || {}, name = this._name(r), N = _CMP_NAMES;
      const facts = dv => '<dl class="facts facts--flat">' +
        '<div class="fact"><dt class="fact-num">' + Number(dv.usage_share || 0).toFixed(1) + '%</dt><dd class="fact-lab">of players</dd></div>' +
        '<div class="fact"><dt class="fact-num">' + this._winHtml(dv) + '</dt><dd class="fact-lab">win rate</dd></div>' +
        '<div class="fact"><dt class="fact-num">' + this._day2(dv.day2_conversion) + '</dt><dd class="fact-lab">made Day 2</dd></div></dl>';
      const href = d => '/decks/' + encodeURIComponent(r.archetype) + (d ? '?division=' + d : '');
      const order = this._shown().slice().sort((a, b) => (b === this.state.my) - (a === this.state.my));
      const blocks = order.map(d => {
        const dv = this._dv(r, d), n = this._players(dv), few = n < ui.FEW_PLAYERS;
        return '<section class="cmp-sheet-div is-' + d + '"><h4 class="cmp-col-name"><i class="cmp-dot" aria-hidden="true"></i>' + N[d] + (d === this.state.my ? '<span class="t-label cmp-mine-word">My division</span>' : '') + '</h4>' +
          '<p class="t-label">' + ui.num(n) + (n === 1 ? ' player' : ' players') + (few ? ', too few to trust the win rate' : '') +
          (dv.lift == null ? '' : '. Against all divisions: ' + (dv.lift > 0 ? '+' : '') + dv.lift.toFixed(1) + ' points of share') + '</p>' +
          (n ? facts(dv) + '<a class="btn btn-secondary btn-lg btn-block see-all" data-does="go" data-vt="deck" href="' + href(d) + '">' + escapeHtml(name) + ' in ' + N[d] + ': best lists</a>' : '') + '</section>';
      }).join('');
      const span = this._span(r);
      return '<p class="t-body cmp-sheet-words">' + escapeHtml(this._shareWords(r)) + '. ' + escapeHtml(this._winWords(r)) + '.</p>' + blocks +
        '<section class="cmp-sheet-div"><h4 class="cmp-col-name">All divisions</h4><p class="t-label">' + ui.num(overall.player_count || 0) + ' players' +
        (span ? '. Biggest difference: ' + span.pts.toFixed(1) + ' points of share' : '') + '</p>' + facts(overall) +
        '<a class="btn btn-secondary btn-lg btn-block see-all" data-does="go" data-vt="deck" href="' + href('') + '">Open ' + escapeHtml(name) + '</a></section>';
    },
    _openDeck(arch, opener) {
      const r = this.state.rows.find(x => x.archetype === arch);
      if (!r) return;
      this.state.openRow = arch;
      document.getElementById('compare-deck-title').textContent = this._name(r) + ' in three divisions';
      document.getElementById('compare-deck-body').innerHTML = this._deckHtml(r);
      MetaScope.sheet.open('compare-deck-sheet', opener);
    },
    // ---- My deck in three divisions: one closed line under the answer ----
    _initMine() {
      const box = document.getElementById('compare-mine3');
      if (!box) return;
      const paint = () => {
        const pin = MetaScope.mine.pin();
        box.hidden = !pin;
        document.getElementById('compare-mine3-title').textContent = pin ? pin.name + ' in three divisions' : '';
        this._mine3Key = '';
        box.querySelector('.m3-body').innerHTML = '';
        if (pin && box.open) this._loadMine3();
      };
      box.addEventListener('toggle', () => { if (box.open) this._loadMine3(); });
      MetaScope.mine.watch(paint);
      // A new scope loads the page again: the open block follows it.
      const load = this.load;
      this.load = (...args) => {
        const out = load.apply(this, args);
        if (box.open && !box.hidden) this._loadMine3();
        return out;
      };
      paint();
    },
    async _loadMine3() {
      const box = document.getElementById('compare-mine3'), mine = MetaScope.mine, pin = mine.pin();
      if (!pin) return;
      const body = box.querySelector('.m3-body'), ui = MetaScope.ui;
      const key = pin.archetype + '|' + mine.scope().split('|')[1];
      if (this._mine3Key === key) return;
      this._mine3Key = key;
      const signal = batch('mine3'), divs = ['masters', 'seniors', 'juniors'];
      body.innerHTML = '<div class="m3-wait">' + ui.skeleton(3, 64) + '</div>';
      try {
        const all = await Promise.all(divs.map(div => mine.fetch(div, signal)));
        if (this._mine3Key !== key) return;
        motion.size(body, () => { body.innerHTML = this._mine3Html(divs, all); });
      } catch (e) {
        if (this._mine3Key !== key) return;
        this._mine3Key = '';
        ui.errorState(body, pin.name + ' in the three divisions', () => this._loadMine3());
      }
    },
    _mine3Html(divs, all) {
      const mine = MetaScope.mine;
      const days = all.map(d => mine.day(d));
      const most = Math.max.apply(null, days.map(x => x.rounds));
      const differ = days.some(x => x.rounds !== days[0].rounds);
      const rows = days.map((x, i) => {
        const name = _CMP_NAMES[divs[i]];
        return '<li class="m3-row"><span class="m3-div"><i class="mk mk--' + divs[i] + '" aria-hidden="true"></i>' + name + '</span>' +
          (x.thin ? '<span class="m3-thin">Too few games in ' + name + ' to project</span>'
            : '<span class="m3-wins"><b>' + x.wins + '</b> wins</span>' +
              (differ ? '<span class="m3-rounds">' + x.rounds + ' rounds</span>' : '') +
              (x.likely ? '<span class="m3-range">' + (x.rough ? 'Rough: most runs ' : 'Most runs ') + x.likely + '</span>' : '') +
              // One scale of rounds: a shorter day is a shorter bar.
              '<span class="m3-bar" style="width:' + (x.rounds / most * 100).toFixed(2) + '%">' + mine.bar(x) + '</span>') + '</li>';
      }).join('');
      return '<ul class="m3-list">' + rows + '</ul>' +
        '<p class="m3-key"><span><i class="mine-seg--unfavorable"></i>Loses</span><span><i class="mine-seg--even"></i>Even</span>' +
        '<span><i class="mine-seg--favorable"></i>Wins</span><span><i class="mine-seg--guess"></i>Few games</span>' +
        '<span class="m3-of">' + (differ ? 'Rounds on one scale' : days[0].rounds + ' rounds') +
        (MetaScope.getDay() !== 'all' ? ', all days' : '') + '</span></p>';
    },

    // The grid: one tile a deck, with its art, what the bars say in words, and three thick labelled bars. A tile opens the deck's sheet.
    _renderRows(list) {
      const body = document.getElementById('compare-m-body'), metric = this.state.metric;
      let fewSaid = false;
      const html = () => list.rows.map((r, i) => {
        const name = this._name(r), mine = r === list.mine, place = list.place(r);
        const words = metric === 'win' ? this._winWords(r) : this._shareWords(r);
        const says = this._shown().map(d => _CMP_NAMES[d] + ' ' + (metric === 'win' ? (MetaScope.ui.noGames(this._dv(r, d)) ? 'no games' : this._dv(r, d).win_rate.toFixed(1) + '% wins') : this._use(r, d).toFixed(1) + '%')).join(', ');
        let line = '';
        if (!fewSaid && !mine && list.few.has(r)) { fewSaid = true; line = '<p class="t-label decks-few cmp-few">Under 30 players or 100 games, not ranked</p>'; }
        return line + '<button type="button" class="tile lit cmp-tile' + (mine ? ' is-mine' : '') + '" data-does="over" aria-haspopup="dialog"' + (i === 0 ? ' data-f="A2-31"' : '') +
          ' data-arch="' + escapeHtml(r.archetype) + '" data-object="deck:' + escapeHtml(r.archetype) + '" data-art-colour="' + escapeHtml(r.archetype) + '"' +
          ' aria-label="' + escapeHtml(name + (mine ? ', my deck' : '') + '. ' + words + '. ' + says) + '">' +
          '<span class="art">' + this._artHtml(r, name, i > 2) + '</span><span class="tile-text">' +
          (mine || place ? '<span class="t-label">' + (mine ? 'My deck' : '') + (mine && place ? ', ' : '') + (place || '') + '</span>' : '') +
          '<span class="tile-name"><span class="t-clip">' + escapeHtml(name) + '</span><i class="row-chev row-chev--go" aria-hidden="true"></i></span>' +
          '<span class="t-label cmp-words">' + escapeHtml(words) + '</span>' + this._barsHtml(r, metric) + '</span></button>';
      }).join('');
      motion.swap(body, () => { body.innerHTML = html(); }, '[data-arch]', 'data-arch');
      if (!this._arrived) { this._arrived = true; body.classList.add('is-arriving'); }
      fadeInImages(body);
      if (window.MetaArt && MetaArt.scan) MetaArt.scan(body);
    },
  };
  /* @end */

  /* @part settings */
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
      this._initUnlock();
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
      await initDivisionTabs();
      await Promise.all([this.loadSummary(), this.loadTournaments(), this.loadLog(), this.loadSetCodeGaps(), this.loadCacheStats(), this.loadBackupStatus(), this.loadDiscoveryStatus()]);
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
      this.askPassword(document.getElementById('settings-unlock-btn'));
    },
    // The password sheet. Nothing is kept beyond what unlocking always kept.
    _initUnlock() {
      const form = document.getElementById('unlock-form'), field = document.getElementById('unlock-password');
      if (!form) return;
      form.addEventListener('submit', e => { e.preventDefault(); this.unlock(); });
      field.addEventListener('input', () => this._unlockError(''));
      // Closed by any route, the typed text goes with it.
      new MutationObserver(() => { const s = document.getElementById('unlock-sheet'); if (s.hidden) field.value = ''; })
        .observe(document.getElementById('unlock-sheet'), { attributes: true, attributeFilter: ['hidden'] });
    },
    askPassword(opener) {
      const field = document.getElementById('unlock-password');
      field.value = '';
      this._unlockError('');
      MetaScope.sheet.open('unlock-sheet', opener);
      field.focus();
    },
    _unlockError(text) {
      const err = document.getElementById('unlock-error'), field = document.getElementById('unlock-password');
      err.textContent = text;
      if (text) field.setAttribute('aria-invalid', 'true'); else field.removeAttribute('aria-invalid');
    },
    async unlock() {
      const field = document.getElementById('unlock-password'), sheet = document.getElementById('unlock-sheet');
      const pwd = field.value;
      if (!pwd) { field.focus(); motion.refuse(field); return; }
      if (this._checking) return;
      this._checking = true;
      this._unlockError('');
      let ok = false, failed = false;
      try {
        const res = await fetch('/api/settings/check-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: pwd }),
        }).then(r => r.json());
        ok = !!(res && res.data && res.data.ok);
        failed = !(res && res.data);
      } catch (e) { failed = true; }
      this._checking = false;
      if (sheet.hidden) return; // cancelled while the server was thinking
      if (!ok) {
        this._unlockError(failed ? 'Could not check the password. Try again.' : 'That is not the password.');
        field.focus();
        field.select();
        motion.refuse(field);
        return;
      }
      sessionStorage.setItem('mdSettingsPwd', pwd);
      MetaScope.sheet.close();
      toast('Edit mode unlocked', 'success');
      const tools = document.getElementById('operator-tools');
      if (tools.open) motion.size(tools, () => this.applyLockState());
      else { this.applyLockState(); tools.open = true; }
      this.loadTournaments();
      this.loadBackupStatus();
    },
    applyLockState() {
      const unlocked = this.isUnlocked();
      // Locked, the fold holds one note and the names of the tools, not forms nobody can use.
      const shut = document.getElementById('operator-locked'), all = document.getElementById('operator-unlocked');
      if (shut) shut.hidden = unlocked;
      // Unlocked, the full table and the cache card say the same and more.
      const seen = document.getElementById('sources-card');
      if (seen) seen.hidden = unlocked;
      if (all) all.hidden = !unlocked;
      const url = document.getElementById('new-url');
      const addBtn = document.getElementById('add-tournament');
      if (url) url.disabled = !unlocked;
      if (addBtn) addBtn.disabled = !unlocked;
      const refresh = document.getElementById('refresh-all');
      if (refresh) refresh.disabled = !unlocked || refresh.classList.contains('loading');
      const ub = document.getElementById('settings-unlock-btn');
      if (ub) ub.textContent = unlocked ? 'Lock tools' : 'Unlock tools';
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
        document.getElementById('data-summary').innerHTML = [['players', s.players], ['matches', s.matches], ['lists', s.decklists]].map(([l, v]) =>
          '<div class="fact"><dt class="fact-num">' + (typeof v === 'number' ? MetaScope.ui.num(v) : v) + '</dt><dd class="fact-lab">' + l + '</dd></div>').join('');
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
        MetaScope.loads.done('health');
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
            '<td>' + escapeHtml(_stampDay((t.date || '') && t.date.slice(0, 10) + 'T12:00:00Z') || '—') + '</td>' +
             '<td>' + scopeBadge + '</td>' +
            '<td class="muted">' + escapeHtml(_stampTime(t.last_scraped_at) || 'never') + '</td>' +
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
             if (!await MetaScope.ask({ title: 'Recover the missing decklists?', text: 'Only the missing ones are read again. Existing decklists stay.', yes: 'Recover' }, b)) return;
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
            if (!await MetaScope.ask({ title: 'Restart this tournament from scratch?', text: 'Its rows and saved import checkpoints are replaced, and fresh source data is fetched.', yes: 'Restart', danger: true }, b)) return;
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
            if (!await MetaScope.ask({ title: 'Remove this tournament?', text: 'All its data goes with it.', yes: 'Remove', danger: true }, b)) return;
            try {
              await api('/api/settings/tournaments/' + b.dataset.remove, { method: 'DELETE' });
              toast('Tournament removed', 'success');
              this.loadTournaments(); this.loadSummary();
            } catch (e) { toast('Remove failed: ' + e.message, 'error'); }
          });
        });
      } catch (e) {
        const verdict = document.getElementById('health-verdict');
        if (verdict && verdict.querySelector('.skeleton')) verdict.textContent = '';
        const stamp = document.getElementById('refresh-last-updated');
        if (stamp && !document.querySelector('.health-row')) stamp.textContent = 'The last check did not load';
        MetaScope.loads.fail('health', e, { what: 'the event list', hosts: ['#data-health'], retry: () => this.loadTournaments() });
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
        return isNaN(d) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).replace('Sept', 'Sep');
      };
      const current = list.filter(t => t.is_active === 1), archived = list.filter(t => t.is_active !== 1);
      const folds = document.getElementById('health-folds'), head = document.getElementById('health-h');
      const open = new Set(Array.from(document.querySelectorAll('#data-health details[open], #health-folds details[open]')).map(d => d.dataset.k));
      const was = k => ' data-k="' + escapeHtml(k) + '"' + (open.has(k) ? ' open' : '');
      this._paintVerdict(current);
      document.getElementById('refresh-last-updated').textContent = _lastCheckLine(current);
      this._paintSources(list);
      if (!list.length) { head.textContent = 'No events yet'; host.innerHTML = ''; folds.innerHTML = ''; return; }
      const parts = current.map(t => {
        const en = t.decklist_enrichment || {}, c = en.counts || {};
        const have = Number(c.complete || 0), expected = Number(c.expected || 0), most = expected > 0 && have / expected >= 0.98;
        let state = 'Waiting';
        if (t.scrape_status === 'failed') state = 'Import failed';
        else if (t.scrape_status === 'in_progress') state = 'Loading';
        else if (en.status === 'complete') state = 'Complete';
        else if (en.status === 'not_published') state = 'Lists not out';
        else if (most) state = 'Nearly all in';
        else if (en.status === 'failed') state = 'Lists missing';
        else if (en.status === 'pending' || en.status === 'in_progress') state = 'Adding lists';
        return { t, have, expected, state, full: t.scrape_status === 'ok' && (en.status === 'complete' || most) };
      });
      // One event: its name, how it stands; opened: the four facts, and the way to that event alone.
      const row = x => {
        const lists = x.expected > 0 ? ui.num(x.have) + ' of ' + ui.num(x.expected) + ' lists' : x.state === 'Lists not out' ? 'Lists are not out yet' : 'No lists counted yet';
        const fact = (k, v) => '<div><dt>' + k + '</dt><dd>' + escapeHtml(v) + '</dd></div>';
        return '<li><details class="row-m health-event" data-object="event:' + escapeHtml(x.t.id) + '"' + was('e' + x.t.id) + '><summary class="item health-row" data-does="fold"><span class="item-content"><span class="item-title health-name">' + escapeHtml(x.t.name || x.t.url) + '</span>' +
          '<span class="item-desc">' + (x.full ? escapeHtml(day(x.t.date) || 'No date') : lists) + '</span></span><span class="item-actions"><i class="row-chev" aria-hidden="true"></i></span></summary>' +
          '<div class="row-more"><dl class="row-facts">' + fact('Date', day(x.t.date) || 'No date') + fact('Lists, all divisions', x.expected > 0 ? ui.num(x.have) + ' of ' + ui.num(x.expected) : 'None yet') + fact('State', x.state) +
            fact('Last checked', _stampDay(x.t.last_scraped_at) || 'Not yet') + '</dl>' +
          // Without lists there are no decks to show.
          '<a class="btn btn-secondary btn-lg btn-block" data-does="go" href="' + (x.have > 0 ? '/' : '/players') + '?t=' + encodeURIComponent(x.t.id) + '">' + (x.have > 0 ? 'See the decks' : 'See the players') + '</a></div></details></li>';
      };
      const fold = (k, title, sub, body) => '<details class="fold"' + was(k) + '><summary class="item" data-does="fold"><span class="item-content"><span class="item-title">' + title + '</span><span class="item-desc">' + sub + '</span></span>' +
        '<span class="item-actions"><i class="row-chev" aria-hidden="true"></i></span></summary><div class="fold-body">' + body + '</div></details>';
      const n = k => k + (k === 1 ? ' event' : ' events');
      const wait = parts.filter(x => !x.full), full = parts.filter(x => x.full);
      head.textContent = !wait.length ? 'Every event has its lists' : wait.length === 1 ? '1 event still waits for lists' : wait.length + ' events still wait for lists';
      host.innerHTML = wait.length ? '<ul class="item-group rows rows--m health-list">' + wait.map(row).join('') + '</ul>' : '';
      folds.innerHTML = (full.length ? fold('full', 'Complete events', n(full.length), '<ul class="item-group rows rows--m health-list">' + full.map(row).join('') + '</ul>') : '') +
        (archived.length ? fold('old', 'Archived events', n(archived.length), '<ul class="health-old">' + archived.map(t => {
          const have = Number(((t.decklist_enrichment || {}).counts || {}).complete || 0), name = escapeHtml(t.name || t.url);
          return '<li><p class="t-body">' + (/^https?:/.test(t.url || '') ? '<a class="btn btn-link" data-does="go" href="' + escapeHtml(t.url) + '" target="_blank" rel="noopener">' + name + '</a>' : name) + '</p>' +
            '<p class="t-label">' + escapeHtml(day(t.date) || 'No date') + ' \u00b7 ' + (have ? ui.num(have) + (have === 1 ? ' list' : ' lists') : 'no lists') + '</p></li>';
        }).join('') + '</ul>') : '');
    },
    // Without the password: where each event comes from, if it counts, and how its import went.
    _paintSources(list) {
      const host = document.getElementById('sources-list');
      if (!host) return;
      const STATE = { ok: ['muted', 'Imported'], failed: ['danger', 'Import failed'], in_progress: ['muted', 'Importing'], rejected_pre_rotation: ['warn', 'Old card rules'] };
      host.innerHTML = list.map(t => {
        const st = STATE[t.scrape_status] || ['muted', 'Waiting'], name = escapeHtml(t.name || t.url);
        const why = [t.scrape_status === 'failed' && t.core_request_failure ? 'Failed request: ' + t.core_request_failure : '', t.import_stop ? t.import_stop.message : ''].filter(Boolean);
        return '<li><p class="t-body">' + (/^https?:/.test(t.url || '') ? '<a class="btn btn-link" data-does="go" href="' + escapeHtml(t.url) + '" target="_blank" rel="noopener" title="' + escapeHtml(t.url) + '">' + name + '</a>' : name) + '</p>' +
          '<p class="t-label">' + st[1] + ' \u00b7 ' + (t.is_active === 1 ? 'active' : 'archived') + ' \u00b7 ' + (_stampTime(t.last_scraped_at) ? 'checked ' + _stampTime(t.last_scraped_at) : 'not checked yet') + '</p>' +
          why.map(w => '<p class="t-label">' + escapeHtml(w) + '</p>').join('') + '</li>';
      }).join('') || '<li class="t-label">No events yet</li>';
    },
    // The one sentence the page leads with, and what is not in yet, by name.
    _paintVerdict(current) {
      const host = document.getElementById('health-verdict');
      if (!host) return;
      const ui = MetaScope.ui, waiting = [], partial = [];
      let full = 0, measured = 0;
      current.forEach(t => {
        const en = t.decklist_enrichment || {}, c = en.counts || {};
        const have = Number(c.complete || 0), expected = Number(c.expected || 0), city = eventCity(t.name || t.url);
        if (have) measured += 1;
        if (t.scrape_status === 'ok' && (en.status === 'complete' || (expected > 0 && have / expected >= 0.98))) full += 1;
        else if (en.status === 'not_published') waiting.push(city);
        else partial.push(city + (expected > 0 ? ' (' + ui.num(have) + ' of ' + ui.num(expected) + ' lists)' : ''));
      });
      const n = current.length, names = x => x.slice(0, 3).join(', ') + (x.length > 3 ? ' and ' + (x.length - 3) + ' more' : '');
      const rest = [waiting.length ? 'Not out yet: ' + names(waiting) + '.' : '', partial.length ? 'Only in part: ' + names(partial) + '.' : ''].filter(Boolean);
      // As in the scope line: an event counts once lists are in.
      host.innerHTML = !n ? '<p class="t-heading">No events yet</p>' : '<p class="scene-num health-say"><span class="t-number">' + (full === n ? n : measured) + ' of ' + n + '</span> <span class="t-body">events are in the numbers</span></p>' +
        (rest.length ? '<p class="sr-only">' + escapeHtml(rest.join(' ')) + '</p>' : '');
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
          '<p class="muted" style="margin:0.75rem 0 0;font-size:12px">Add each code to ' +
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
        toast('Added. The scrape runs in the background.', 'success');
        input.value = '';
        this.loadTournaments();
      } catch (e) { toast('Could not add: ' + e.message, 'error'); }
      finally { btn.disabled = false; }
    },
    async loadCacheStats() {
      try {
        const data = await api('/api/card-image-cache');
        const count = (data && data.count != null) ? data.count : '—';
        const fmt = (ts) => _stampTime(ts) || '—';
        const open = document.getElementById('sources-cache');
        if (open) open.textContent = 'Card images kept: ' + (data && data.count != null ? MetaScope.ui.num(data.count) + ', ' + MetaScope.ui.num(data.resolved) + ' with a picture, ' + MetaScope.ui.num(data.unresolved) + ' without' +
          (data.count ? '. Oldest ' + _stampDay(data.oldest_cached_at) + ', newest ' + _stampDay(data.newest_cached_at) : '') : 'no count') + '.';
        const elCount = document.getElementById('cache-stat-count');
        const elOldest = document.getElementById('cache-stat-oldest');
        const elNewest = document.getElementById('cache-stat-newest');
        if (elCount) elCount.textContent = count;
        if (elOldest) elOldest.textContent = fmt(data && data.oldest_cached_at);
        if (elNewest) elNewest.textContent = fmt(data && data.newest_cached_at);
      } catch (e) {
        const open = document.getElementById('sources-cache');
        if (open) open.textContent = 'The card image counts did not load.';
      }
    },
    async clearImageCache() {
      if (!this.isUnlocked()) {
        toast('Unlock edit mode to clear the cache', 'warn');
        return;
      }
      if (!await MetaScope.ask({ title: 'Clear the card image cache?', text: 'All ' + (document.getElementById('cache-stat-count').textContent || '') + ' entries go. They are fetched again on the next load.', yes: 'Clear', danger: true })) return;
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
        const date = data.backed_up_at ? _stampTime(data.backed_up_at) : '—';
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
        const open = document.getElementById('sources-labs');
        if (open) {
          const at = data && _stampTime(data.checked_at), added = (data && data.added) || [];
          open.textContent = !at ? 'Limitless Labs has not been checked for new events yet.'
            : !data.ok ? 'The last check of Limitless Labs failed, ' + at + ': ' + (data.error || 'unknown error')
              : 'Limitless Labs last checked ' + at + '. ' + (added.length ? 'Added: ' + added.map(a => a.label).join(', ') + '.' : 'No new events.');
        }
        if (!data || !data.checked_at) {
          line.textContent = 'Tournament discovery has not run yet — click "Check Limitless Labs Now" or wait for tomorrow\'s scheduled check.';
          return;
        }
        const when = _stampTime(data.checked_at);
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
        const open = document.getElementById('sources-labs');
        if (open) open.textContent = 'The last check of Limitless Labs did not load.';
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
          toast('Added ' + added.length + ' new tournament' + (added.length === 1 ? '' : 's') + ', scraping now', 'success');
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
          toast('Scrape started. Check the log below for progress.', 'success');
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
                btn.disabled = !this.isUnlocked();
                btn.classList.remove('loading');
                _loadLastUpdated();
                _self.loadTournaments();
                _self.loadSummary();
                _self.loadSetCodeGaps();
                if (attempts >= maxAttempts && st.running) {
                  toast('The scrape still runs. Check the log for status.', 'warn');
                }
              }
            } catch (e) {
              if (attempts >= maxAttempts) { clearInterval(poll); btn.disabled = !this.isUnlocked(); btn.classList.remove('loading'); }
            }
          }, 5000);
        } catch (e) {
          // 409 = already running — not an error, just inform.
          const msg = (e && e.message) || '';
          if (msg.toLowerCase().includes('already running')) {
            toast('A scrape already runs. Check the log below.', 'warn');
          } else {
            toast('Failed to start scrape: ' + msg, 'error');
          }
          btn.disabled = !this.isUnlocked();
          btn.classList.remove('loading');
        }
      }, null, { title: 'Start the scrape?', yes: 'Scrape' });
    }
  };
  /* @end */

  /* @part last */
  // Which call opens which popup again after Back from another page, and when the
  // page is ready for it. A new popup needs one line here, or none if it is a
  // plain sheet opened by id.
  const _deck = () => !!(MetaScope.deckDetail.state.detail || {}).summary, _dash = MetaScope.dashboard;
  [
    ['deckDetail', 'openExplain', 'verdict-sheet', _deck], ['deckDetail', 'openPair', 'pair-sheet', _deck],
    ['deckDetail', 'openMatchupSheet', 'matchup-sheet', _deck], ['deckDetail', 'openRoundSheet', 'round-sheet', _deck],
    ['deckDetail', 'openPlayerSheet', 'player-sheet', _deck], ['deckDetail', 'openPlayerList', 'list-sheet', _deck],
    ['deckDetail', 'openBaselineViewer', 'list-sheet', _deck], ['deckDetail', 'openCardSheet', 'card-sheet', _deck],
    ['dashboard', '_openPairSheet', 'pair-sheet', () => !!_dash.state.matrix], ['dashboard', 'openMatchupModal', 'matchup-modal', () => !!_dash.state.matrix],
    ['dashboard', 'openConversionModal', 'conversion-modal', () => (_dash.state.conversion || []).length > 0],
    ['dashboard', 'openArchetypeModal', 'archetype-modal', () => (_dash.state.stats || []).length > 0],
    ['dashboard', 'openChartModal', 'meta-chart-modal', () => (_dash.state.stats || []).length > 0],
    ['pairSheet', 'open', 'pair-sheet', () => document.body.dataset.page !== 'dashboard' || !!_dash.state.matrix, true],
  ].forEach(r => MetaScope.ui.layer.reopens(...r));
  /* @end */
  window.addEventListener('load', () => { setTimeout(() => { MetaScope.ui.layer.reopen(); MetaScope.pairSheet.fromAddress(); }, 0); });

  MetaScope.utils = { api, toast, confirmToast, progressToast, escapeHtml, getDivision, archetypeLink, initDivisionTabs, cardImageAttrs, fadeInImages };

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

/* @part quiz */
// ------------------------------------------------------------
// Deck Quiz module
// ------------------------------------------------------------
(function () {
  const { api, toast, confirmToast, escapeHtml, initDivisionTabs } = window.MetaScope.utils;
  const MS = window.MetaScope;
  const quizDeck = r => MS.ui.deckName(r) + (r && r.no_partner ? ', no partner' : '');
  // The picture of a deck by its name, at the width it is drawn; without one the deck's colour stays.
  let _quizArts = null;
  async function quizArt(img, name, px, known) {
    try {
      _quizArts = _quizArts || Promise.all(['variant', 'family'].map(m => api('/api/decks?division=all&merge=' + m, { timeoutMs: 45000 }))).then(both => Object.assign({}, ...both.map(rows => Object.fromEntries((rows || []).filter(r => r.card_image_url).map(r => [r.archetype, r.card_image_url])))));
      const url = known || (await _quizArts)[name]; if (!url || !img) return false;
      return await new Promise(done => { img.onload = () => { img.classList.add('is-in'); done(true); }; if (window.MetaArt) MetaArt.sized(img, url, px); else img.src = url; });
    } catch (e) { _quizArts = null; return false; }
  }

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
      document.getElementById('quiz-next-btn').addEventListener('click', () => this.next());
      // Keyboard shortcut: digits 1-4 pick options
      document.addEventListener('keydown', (e) => {
        if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
        if (document.getElementById('quiz-question').hidden) return;
        const n = parseInt(e.key, 10);
        if (n >= 1 && n <= 4) {
          const opts = document.querySelectorAll('.quiz-option');
          if (opts[n - 1]) opts[n - 1].click();
        }
      });
      this._fan();
      await this.loadQuestions();
    },
    // Three of the most played decks, dealt once.
    async _fan() {
      const host = document.getElementById('quiz-fan');
      if (!host) return;
      let rows = [];
      try { rows = await api('/api/decks?division=' + MS.utils.getDivision() + '&merge=family', { timeoutMs: 45000 }) || []; } catch (e) { return; }   // the ground stands without them
      const top = rows.filter(r => r.card_hint && !MS.ui.isUnknown(r.archetype)).sort((a, b) => b.usage_share - a.usage_share).slice(0, 3);
      await Promise.all(top.map((r, i) => { const img = new Image(); img.alt = ''; host.children[i].appendChild(img); return quizArt(img, r.archetype, 264, r.card_image_url); }));
      host.classList.add('is-in');
    },
    async loadQuestions() {
      const startBtn = document.getElementById('quiz-start-btn');
      const host = document.getElementById('quiz-load-error');
      startBtn.disabled = true;
      MS.loads.start('quiz');
      try {
        const data = await api('/api/quiz/questions');
        this.state.questions = data.questions || [];
        document.getElementById('quiz-step-total').textContent = data.num_questions;
      } catch (e) {
        MS.loads.fail('quiz', e, { what: 'the quiz', hosts: [host], retry: () => this.loadQuestions() });
        return;
      }
      MS.loads.done('quiz');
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
      const card = document.getElementById('quiz-step');
      // Forward comes in from the right, Back from the left. Re-adding the class replays it.
      const back = this.state.index < this._at;
      this._at = this.state.index;
      card.classList.remove('quiz-anim-in', 'quiz-anim-back');
      void card.offsetWidth; // force reflow so the animation re-runs
      card.classList.add(back ? 'quiz-anim-back' : 'quiz-anim-in');

      document.getElementById('quiz-prompt').textContent = q.prompt;
      document.getElementById('quiz-sub').textContent = q.subtitle || '';
      document.getElementById('quiz-step-num').textContent = (this.state.index + 1);

      const fill = document.getElementById('quiz-progress-fill');
      const pct = Math.round((this.state.index / this.state.questions.length) * 100);
      fill.style.width = Math.max(4, pct) + '%';

      this._paintLog();
      const optsBox = document.getElementById('quiz-options');
      const current = this.state.answers[this.state.index];
      const keyed = !MS.ui.isPhone();
      optsBox.innerHTML = q.options.map((o, i) => (
        '<button type="button" class="card quiz-option' + (current === i ? ' selected' : '') + '" data-does="pick" data-index="' + i + '" aria-pressed="' + (current === i) + '">' +
          '<span class="qo-emoji" aria-hidden="true">' + escapeHtml(o.emoji || '') + '</span>' +
          '<span class="qo-text">' + escapeHtml(o.text) + '</span>' +
          (keyed ? '<kbd class="kbd qo-pick" aria-hidden="true">' + (i + 1) + '</kbd>' : '') +
        '</button>'
      )).join('');
      optsBox.querySelectorAll('.quiz-option').forEach(btn => {
        btn.addEventListener('click', () => {
          const i = parseInt(btn.dataset.index, 10);
          this.choose(i);
        });
      });

      const last = (this.state.index === this.state.questions.length - 1), next = document.getElementById('quiz-next-btn');
      next.hidden = current === null;   // a pick goes on by itself: Next is only for an answer that stands already
      next.textContent = last ? 'See my deck' : 'Next';
      document.getElementById('quiz-nav-hint').textContent = MS.ui.isPhone() ? '' : 'Or press 1 to ' + q.options.length;
      // The focus follows the question, so a keyboard or screen reader starts from it.
      document.getElementById('quiz-prompt').focus();
    },
    // Beside the question on a wide screen: the ten questions, with what you said. An earlier one is a way back.
    _paintLog() {
      const host = document.getElementById('quiz-log');
      if (!host) return;
      const { questions, answers, index } = this.state;
      host.innerHTML = questions.map((q, i) => {
        const a = answers[i] == null ? null : q.options[answers[i]];
        const words = '<span class="quiz-log-n">' + (i + 1) + '</span><span class="t-clip">' + (a ? escapeHtml(a.text) : i === index ? 'This question' : '') + '</span>';
        return '<li>' + (i < index
          ? '<button type="button" class="quiz-log-row" data-does="back" data-go="' + i + '" aria-label="Back to question ' + (i + 1) + (a ? ', you said ' + escapeHtml(a.text) : '') + '">' + words + '<i class="row-chev row-chev--go" aria-hidden="true"></i></button>'
          : '<div class="quiz-log-row"' + (i === index ? ' aria-current="step"' : '') + '>' + words + '</div>') + '</li>';
      }).join('');
      host.querySelectorAll('[data-go]').forEach(b => b.addEventListener('click', () => this.back(this.state.index - Number(b.dataset.go))));
    },
    choose(optionIndex) {
      if (this._timer) return; // a second tap must not skip a question
      this.state.answers[this.state.index] = optionIndex;
      this._save();
      // Visual confirm
      const opts = document.querySelectorAll('.quiz-option');
      opts.forEach((o, i) => { o.classList.toggle('selected', i === optionIndex); o.setAttribute('aria-pressed', String(i === optionIndex)); });
      this._paintLog();
      // Advance after a short beat so the user sees their pick.
      this._timer = setTimeout(() => {
        this._timer = null;
        this.next();
      }, 240);
    },
    // A pick goes on by itself; Next is for an answer that stands already.
    next() {
      if (this._timer || this.state.answers[this.state.index] == null) return;
      if (this.state.index < this.state.questions.length - 1) {
        this.state.index += 1;
        this._pushStep(this.state.index);
        this.renderCurrent();
      } else this.submit();
    },
    back(steps = 1) {
      if (this.state.index < steps) { if (this._histIndex() === 0) window.history.back(); else this.show('quiz-intro'); return; }   // from the first question to the start
      clearTimeout(this._timer);
      this._timer = null;
      if (this._histIndex() === this.state.index) { window.history.go(-steps); return; }
      this.state.index -= steps;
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
        MS.go('/quiz/result?a=' + encodeURIComponent(data.token));
      } catch (e) {
        if (run !== this._run) return;
        toast('Could not compute result: ' + e.message, 'error');
        this.show('quiz-question');
      }
    },
  };

  // ---------- Quiz result page ----------
  // The three sliders, and the words "Why this deck" uses for them.
  const QUIZ_SCALES = [
    { k: 'a', neg: 'Control', pos: 'Aggro' },
    { k: 'c', neg: 'Linear', pos: 'Combo' },
    { k: 'r', neg: 'Steady', pos: 'Risky' },
  ];
  function divisionLabel(d) {
    return d.charAt(0).toUpperCase() + d.slice(1);
  }
  function fmtPct(n, dp) {
    if (n == null || isNaN(n)) return '—';
    return Number(n).toFixed(dp == null ? 1 : dp) + '%';
  }
  function fitNumber(rec) {
    return Math.round(rec.fit_score != null ? rec.fit_score : rec.fit);
  }
  // The server note about set codes is only true when a card line lacks one.
  function setCodeNote(text) {
    const lines = String(text || '').split('\n').filter(l => /^\d+\s/.test(l));
    const missing = lines.filter(l => !/\s[A-Z][A-Z0-9-]{1,5}\s+[A-Z]{0,3}\d+[a-z]?\s*$/.test(l)).length;
    const base = 'In TCG Live: Decks, Import.';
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
      document.addEventListener('md:mydeck', () => this._paintPin());
      document.getElementById('qr-modal-close').addEventListener('click', () => this.closeModal());
      document.getElementById('qr-modal-backdrop').addEventListener('click', () => this.closeModal());
      document.getElementById('qr-modal-copy').addEventListener('click', () => this.copyDecklist());
      document.getElementById('qr-modal-download').addEventListener('click', () => this.downloadDecklist());
      document.getElementById('qr-alt-list').addEventListener('click', () => {
        const rec = this._alt, b = this._altFrom; if (!rec) return;
        MS.sheet.close();   // no sheet on a sheet: this one leaves first
        setTimeout(() => this.openDecklist(rec.archetype, b, quizDeck(rec)), MS.motion.still() ? 60 : 260);
      });
      await this.load();
    },
    async load() {
      const token = document.getElementById('quiz-result-stage').dataset.token || '';
      if (!token) { this.showError(); return; }
      MS.loads.start('quiz-result');
      try {
        const data = await api('/api/quiz/result/' + encodeURIComponent(token));
        MS.loads.done('quiz-result');
        this.state.result = data;
        this.render(data);
      } catch (e) {
        console.error(e);
        // A 4xx means the link itself is bad. Anything else is worth a retry.
        if (e.httpStatus >= 400 && e.httpStatus < 500) { MS.loads.done('quiz-result'); this.showError(); }
        else MS.loads.fail('quiz-result', e, { what: 'your result', hosts: ['#quiz-result-loading'], retry: () => this.load() });
      }
    },
    showError() {
      document.getElementById('quiz-result-loading').remove();
      const err = document.getElementById('quiz-result-error');
      err.hidden = false;
      err.classList.remove('hidden');
    },
    render(data) {
      // The small show is for arriving at a result, not for coming back to it.
      const nav = (performance.getEntriesByType && performance.getEntriesByType('navigation')[0]) || {};
      this._arrive = nav.type !== 'back_forward';
      // Gone, not hidden: the first title in the page is the result's own.
      ['quiz-result-loading', 'quiz-result-error'].forEach(id => { const e = document.getElementById(id); if (e) e.remove(); });
      const root = document.getElementById('quiz-result-content');
      root.hidden = false;
      root.classList.remove('hidden');

      this._others = data.alternatives || [];
      this.renderHero(data.primary, data.personality);
      this.renderPersonality(data.personality, data.vector, data.primary);
      this.renderDivisions(data.primary);
      this.renderAlternatives(data.alternatives || []);
      this.renderAnswers(data.answers || []);
      this._vector = data.vector || {};
      this._answers = data.answers || [];
      this._loadWhy();
      this._arrival(data.primary);
    },
    // The one page that puts on a small show: the match counts up, the sliders
    // grow from the middle. The division bars stand at their length from the start, so a
    // saved or printed page never shows them empty; in view they grow by transform (page-quiz.css).
    _arrival(rec) {
      const meters = document.getElementById('qr-personality');
      const grow = host => host.querySelectorAll('[data-width]').forEach(b => {
        b.style.width = b.dataset.width;
        if (b.dataset.left) b.style.left = b.dataset.left;
      });
      const fit = document.querySelector('.qr-hero-fit-num');
      if (!this._arrive) {
        if (fit) fit.textContent = fitNumber(rec) + '%';
        grow(meters);
        return;
      }
      if (fit) MS.motion.number(fit, fitNumber(rec) + '%');
      MS.motion.bars(meters, () => grow(meters));
    },
    // Three lines from what the player said: for each scale the sliders show,
    // strongest first, the answer that moved it most.
    async _loadWhy() {
      try {
        const data = await api('/api/quiz/questions');
        MS.loads.done('quiz-why');
        this._renderWhy(data.questions || []);
      } catch (e) {
        MS.loads.fail('quiz-why', e, { keep: true, retry: () => this._loadWhy() });
      }
    },
    _renderWhy(questions) {
      const list = document.getElementById('qr-why-lines');
      if (!list) return;
      const said = this._answers.map(a => {
        const q = questions.find(x => x.id === a.question_id);
        const o = q && q.options.find(x => x.text === a.answer_text);
        return o ? { text: a.answer_text, v: o.v } : null;
      }).filter(Boolean);
      const used = new Set();
      const lines = QUIZ_SCALES
        .map(s => ({ s, val: Number(this._vector[s.k]) || 0 }))
        .filter(x => x.val !== 0)
        .sort((x, y) => Math.abs(y.val) - Math.abs(x.val))
        .slice(0, 3)
        .map(x => {
          const sign = x.val > 0 ? 1 : -1;
          const most = Math.max(...said.map(a => (a.v[x.s.k] || 0) * sign));
          if (!(most > 0)) return '';
          const tied = said.filter(a => (a.v[x.s.k] || 0) * sign === most);
          const pick = tied.find(a => !used.has(a.text)) || tied[0];
          used.add(pick.text);
          return '<li>You said: <strong>' + escapeHtml(pick.text) + (/[.!?]$/.test(pick.text) ? '' : '.') + '</strong> That points to ' +
            (sign > 0 ? x.s.pos : x.s.neg).toLowerCase() + '.</li>';
        }).join('');
      list.innerHTML = lines;
    },
    _paintPin() {
      const btn = document.getElementById('qr-pin-btn');
      if (!btn) return;
      const on = MS.ui.myDeck.is(btn.dataset.archetype);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      btn.lastChild.textContent = on ? 'Pinned' : 'Pin deck';
    },
    // Behind Your answers: how you play, why this deck, how the match is made.
    renderPersonality(p, vec, rec) {
      if (!p) return;
      const axes = QUIZ_SCALES.map(s => ({ neg: s.neg, pos: s.pos, val: Number(vec[s.k]) || 0, range: 6 }));
      const meters = axes.map(a => {
        const pct = Math.max(0, Math.min(100, ((a.val + a.range) / (a.range * 2)) * 100));
        return '<div class="qr-meter" role="img" aria-label="' + a.neg + ' to ' + a.pos + ': ' + (a.val ? 'leans ' + (a.val > 0 ? a.pos : a.neg) : 'in the middle') + '">' +
          '<span' + (a.val < 0 ? ' class="is-side"' : '') + '>' + a.neg + '</span>' +
          '<div class="qr-meter-track"><div class="qr-meter-fill" style="left:50%; width:0%; background:' + p.color + '" data-left="' + Math.min(50, pct).toFixed(1) + '%" data-width="' + Math.abs(pct - 50).toFixed(1) + '%"></div><div class="qr-meter-mid" aria-hidden="true"></div></div>' +
          '<span' + (a.val > 0 ? ' class="is-side"' : '') + '>' + a.pos + '</span></div>';
      }).join('');
      document.getElementById('qr-personality').innerHTML = '<div class="qr-why"><p class="t-body">' + escapeHtml(p.blurb) + '</p><div class="qr-meters">' + meters + '</div>' +
        (rec ? '<h3 class="t-strong">Why ' + escapeHtml(quizDeck(rec)) + '</h3><p class="t-body">' + escapeHtml(rec.blurb || '') + '</p>' : '') + '<ul id="qr-why-lines"></ul>' +
        '<p class="t-label">Match: how close the deck is to your answers. 100% is a perfect fit. It does not say how often it wins.</p></div>';
    },
    // The pick follows your answers. When it is losing, name the closest deck
    // that is winning, so nobody sleeves up a weak deck without knowing.
    _saferHtml() {
      const safer = (this._others || []).find(a => a.win_rate >= 50);
      if (!safer) return ' It is not the safest pick.';
      return ' For results, the closest winning deck is <a class="btn btn-link" data-does="go" href="/decks/' + encodeURIComponent(safer.archetype) + '">' +
        escapeHtml(quizDeck(safer)) + '</a>: ' + fitNumber(safer) + '% match, wins ' + fmtPct(safer.win_rate, 1) + '.';
    },
    // Who you are, the deck, the match; right under it what you can do with it.
    renderHero(rec, p) {
      const el = document.getElementById('qr-hero');
      if (!rec) {
        el.innerHTML = '<div class="ds-empty empty"><strong>No deck to suggest yet</strong><a class="btn btn-secondary btn-lg" data-does="go" href="/decks?chip=all">All decks</a></div>';
        return;
      }
      const tile = (attrs, icon, word) => '<' + attrs + ' class="act-tile"><span class="feat-icon" aria-hidden="true">' + MS.icon(icon, 24) + '</span><span>' + word + '</span></' + attrs.split(' ')[0] + '>';
      el.innerHTML = '<div class="scene scene--split is-lead" data-object="deck:' + escapeHtml(rec.archetype) + '" data-art-colour="' + escapeHtml(rec.archetype) + '">' +
          '<span class="scene-art"><img alt=""></span>' +
          '<div class="scene-text"><h1 class="badge qr-personality-name">You are ' + escapeHtml(p ? p.name : 'a player') + '</h1>' +
          '<h2 class="t-title qr-hero-name"><span>' + escapeHtml(quizDeck(rec)) + '</span></h2>' +
          '<p class="scene-num"><span class="t-number qr-hero-fit-num">0%</span><span class="t-body">match with your answers</span></p></div></div>' +
        '<div class="qr-acts qr-hero-actions" data-object="deck:' + escapeHtml(rec.archetype) + '">' +
          '<a class="btn btn-primary btn-xl btn-block quiz-cta" data-does="go" href="/decks/' + encodeURIComponent(rec.archetype) + '">Open deck</a>' +
          '<div class="act-tiles">' + tile('button type="button" data-does="over" aria-haspopup="dialog" data-action="view-decklist"', 'list', 'See the list') +
            tile('button type="button" data-does="pin" id="qr-pin-btn" data-archetype="' + escapeHtml(rec.archetype) + '"', 'pin', 'Pin deck') +
            tile('button type="button" data-does="share" id="qr-share-btn"', 'share', 'Share') + tile('a data-does="go" id="qr-retake-btn" href="/quiz"', 'refresh', 'Try again') + '</div>' +
          (rec.win_rate != null && rec.win_rate < 48 ? '<p class="t-body qr-say">It wins ' + fmtPct(rec.win_rate, 1) + ', less than average right now.' + this._saferHtml() + '</p>' : '') +
        '</div>';
      quizArt(el.querySelector('.scene-art > img'), rec.archetype, window.innerWidth >= 1024 ? 780 : 484);
      el.querySelector('[data-action="view-decklist"]').addEventListener('click', e => this.openDecklist(rec.archetype, e.currentTarget, quizDeck(rec)));
      el.querySelector('#qr-share-btn').addEventListener('click', e => this.copyShareLink(e.currentTarget));
      el.querySelector('#qr-pin-btn').addEventListener('click', () => {
        const my = MS.ui.myDeck;
        my.set(my.is(rec.archetype) ? null : rec.archetype, MS.ui.deckName(rec));
      });
      this._paintPin();
    },
    renderDivisions(rec) {
      const el = document.getElementById('qr-divisions');
      if (!rec || !rec.divisions) { document.querySelector('.qr-numbers').hidden = true; return; }
      const divs = ['masters', 'seniors', 'juniors'].map(d => ({ d, v: rec.divisions[d] }));
      const row = (name, say) => '<tr><th scope="row">' + name + '</th>' + divs.map(say).join('') + '</tr>';
      const win = v => '<td class="' + (v == null ? '' : MS.ui.bucket(v) === 'favorable' ? 't-win' : MS.ui.bucket(v) === 'unfavorable' ? 't-lose' : '') + '">' + fmtPct(v, 1) + '</td>';
      el.innerHTML = '<table class="qr-table"><thead><tr><th><span class="sr-only">Number</span></th>' + divs.map(x => '<th scope="col">' + divisionLabel(x.d) + '</th>').join('') + '</tr></thead><tbody>' +
        row('Win rate', x => win(x.v.win_rate)) + row('Of all players', x => '<td>' + fmtPct(x.v.usage_share || 0, 1) + '</td>') +
        row('Made Day 2', x => '<td>' + (x.v.day2_conversion != null ? Math.round(x.v.day2_conversion) + '%' : '\u2013') + '</td>') + row('Players', x => '<td>' + MS.ui.num(x.v.player_count || 0) + '</td>') + '</tbody></table>' +
        '<p class="t-label">All divisions: ' + fmtPct(rec.win_rate, 1) + ' wins, ' + fmtPct(rec.usage_share, 1) + ' of all players, ' + MS.ui.num(rec.player_count || 0) + ' players. Current Meta, this exact version.' +
        (divs.some(x => (x.v.player_count || 0) < 30) ? ' Under 30 players says little.' : '') + '</p>';
    },
    // The others: picture, name, match. A press opens what it is, its list and its page.
    renderAlternatives(alts) {
      const grid = document.getElementById('qr-alts-grid'), h = document.getElementById('qr-alts-h');
      if (!alts.length) { h.textContent = 'Your answers point to one deck'; grid.hidden = true; return; }
      h.textContent = alts.length === 1 ? '1 other deck fits you too' : alts.length + ' other decks fit you too';
      grid.innerHTML = alts.map((rec, i) => '<button type="button" class="tile lit" data-does="over" aria-haspopup="dialog" data-object="deck:' + escapeHtml(rec.archetype) + '" data-i="' + i + '" data-art-colour="' + escapeHtml(rec.archetype) + '">' +
        '<span class="art"><img alt=""></span><span class="tile-text"><span class="tile-name qr-alt-name"><span class="t-clip">' + escapeHtml(quizDeck(rec)) + '</span><i class="row-chev row-chev--go" aria-hidden="true"></i></span>' +
        '<span class="tile-num">' + fitNumber(rec) + '%</span><span class="t-label">match</span></span></button>').join('');
      grid.querySelectorAll('.tile').forEach(b => {
        const rec = alts[Number(b.dataset.i)];
        quizArt(b.querySelector('img'), rec.archetype, 312);
        b.addEventListener('click', () => this._openAlt(rec, b));
      });
    },
    _openAlt(rec, opener) {
      this._alt = rec; this._altFrom = opener;
      document.getElementById('qr-alt-title').textContent = quizDeck(rec);
      document.getElementById('qr-alt-go').href = '/decks/' + encodeURIComponent(rec.archetype);
      const fact = (n, l) => '<div class="fact"><dt class="fact-num">' + n + '</dt><dd class="fact-lab">' + l + '</dd></div>';
      document.getElementById('qr-alt-body').innerHTML = '<p class="sheet-lead">' + escapeHtml(rec.blurb || '') + '</p><dl class="facts facts--flat qr-alt-facts">' +
        fact(fitNumber(rec) + '%', 'match') + fact(fmtPct(rec.win_rate, 1), rec.win_rate != null && rec.win_rate < 48 ? 'wins, low' : 'wins') + fact(fmtPct(rec.usage_share, 1), 'of players') + '</dl>';
      MS.sheet.open('qr-alt-sheet', opener);
    },
    renderAnswers(answers) {
      document.getElementById('qr-answers-n').textContent = answers.length + ' questions, and why this deck';
      document.getElementById('qr-answers-grid').innerHTML = answers.map(a => '<li><p class="t-label">' + escapeHtml(a.prompt) + '</p><p class="t-strong"><span aria-hidden="true">' + escapeHtml(a.answer_emoji || '') + '</span> ' + escapeHtml(a.answer_text) + '</p></li>').join('');
    },
    async copyShareLink(btn) {
      const url = window.location.href;
      try {
        await navigator.clipboard.writeText(url);
        MS.motion.say(btn.lastChild, 'Copied'); toast('Link copied', 'success');
      } catch (e) {
        this._copyByHand('Copy this link', url, btn);
      }
    },
    // The browser would not copy: show the text, already selected.
    _copyByHand(title, text, opener) {
      const box = document.getElementById('qr-copy-text');
      document.getElementById('qr-copy-title').textContent = title;
      box.value = text;
      box.rows = Math.min(12, Math.max(3, text.split('\n').length));
      MS.sheet.open('qr-copy-sheet', opener);
      box.focus({ preventScroll: true });
      box.select();
      box.scrollTop = 0;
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
      title.textContent = (name || archetype) + ' decklist';
      body.innerHTML = '<span class="sr-only" role="status">Loading…</span>' + MS.ui.skeleton(8, 20);
      if (modal.hidden || modal._leave) {
        MS.motion.stay(modal);
        modal.hidden = false;
        modal.classList.remove('hidden');
        MS.ui.layer.open(modal, () => this.closeModal(), opener);
        MS.sheet.dress(modal, () => this.closeModal());
      }
      title.focus({ preventScroll: true });
      const stale = () => gen !== this._gen || modal.hidden || modal._leave;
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
          (sourceText ? '<p class="t-label qr-modal-source">' + sourceText + '</p>' : '') +
          '<pre class="qr-modal-pre">' + escapeHtml(data.text) + '</pre>' +
          '<p class="t-label qr-modal-note">' + setCodeNote(data.text) + '</p>'
        );
        copyBtn.disabled = dlBtn.disabled = false;
      } catch (e) {
        if (stale()) return;
        // 4xx is an answer ("no list for this deck"), not something to retry.
        if (e.httpStatus >= 400 && e.httpStatus < 500) {
          body.innerHTML = '<div class="ds-empty empty" role="alert"><strong>No decklist to show</strong><span>' + escapeHtml(e.message || 'This deck has no published list in the current meta.') + '</span></div>';
        } else {
          MS.ui.errorState(body, 'decklist', () => this.openDecklist(archetype, opener, name));
        }
      }
    },
    closeModal() {
      const modal = document.getElementById('qr-modal');
      if (!modal || modal.hidden || modal._leave) return;
      MS.ui.layer.closed(modal);
      MS.motion.leave(modal, () => { modal.hidden = true; modal.classList.add('hidden'); });
    },
    async copyDecklist() {
      if (!this._currentDecklist) return;
      try {
        await navigator.clipboard.writeText(this._currentDecklist.text);
        MS.motion.say(document.getElementById('qr-modal-copy'), 'Copied');
      } catch (e) {
        this._copyByHand('Copy list', this._currentDecklist.text, document.getElementById('qr-modal-copy'));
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
/* @end */
