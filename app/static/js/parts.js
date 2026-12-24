/* The browser's half of app/js_parts.py. It is put inside the shared part of
 * main.js as it is served; the whole file does not have it and does not need it.
 *
 * Every object of a part that is not here yet (MetaScope.deckDetail, say) is a
 * reader: whoever reads it first gets the part fetched there and then, waits for
 * it, and goes on with the real object. So no caller has to know about parts. */
function mdParts(stamp, home, kit, last) {
  const MS = window.MetaScope, tag = document.currentScript, here = new Set(), waiting = [];
  const list = k => (tag && tag.dataset[k] || '').split(' ').filter(Boolean);
  const own = list('own'), later = list('later'), layer = MS.ui.layer, reopens = layer.reopens;
  const url = name => tag.src.replace(/([?&]part=)[^&]*/, '$1' + name);
  let quiet = false, ended = false;

  // The table of popups that come back after Back names methods of all pages.
  // A line about a part that is not here waits for that part.
  layer.reopens = function (...line) {
    if (home[line[0]] && !here.has(home[line[0]])) waiting.push(line); else reopens.apply(layer, line);
  };
  function end() {
    if (ended) return;
    ended = true; quiet = true;
    try { last(); } finally { quiet = false; }
  }
  window.mdPart = (name, v, run) => {
    if (here.has(name)) return;
    if (v !== stamp) { renew(); return; }
    run(kit);
    here.add(name);
    waiting.splice(0).forEach(line => layer.reopens(...line));
    if (own.every(p => here.has(p))) end();
  };

  // Another release answered: the page loads again, once.
  function renew() {
    try {
      if (Date.now() - Number(sessionStorage.getItem('mdRenew') || 0) < 60000) return;
      sessionStorage.setItem('mdRenew', String(Date.now()));
    } catch (e) { return; }
    window.location.reload();
  }
  window.mdPartGone = renew;

  // Waits for the answer on purpose: the caller is in the middle of a line.
  function now(name) {
    if (here.has(name)) return;
    try {
      const ask = new XMLHttpRequest();
      ask.open('GET', url(name), false);
      ask.send();
      if (ask.status !== 200) return;
      const s = document.createElement('script');
      s.text = ask.responseText;
      document.head.appendChild(s).remove();
    } catch (e) { /* the caller looks whether it is here */ }
  }
  const all = Array.from(new Set(Object.values(home)));
  Object.keys(home).forEach(thing => {
    const put = value => Object.defineProperty(MS, thing, { value, writable: true, configurable: true, enumerable: true });
    Object.defineProperty(MS, thing, {
      configurable: true, enumerable: true, set: put,
      get() {
        if (quiet) return { state: {} };
        const got = () => (Object.getOwnPropertyDescriptor(MS, thing) || {}).value;
        now(home[thing]);
        if (!got()) now(home[thing]);
        if (!got()) all.forEach(now);   // everything the whole file has
        if (!got()) {
          kit.toast('A part of this page did not load. Check the connection and try again.', 'error');
          throw new Error('MetaScope.' + thing + ' did not load');
        }
        return got();
      },
    });
  });

  if (!own.length) end();
  window.addEventListener('load', () => {
    end();
    if (tag && tag.dataset.wide && window.innerWidth <= 640) return;
    later.filter(p => !here.has(p)).forEach(p => {
      const s = document.createElement('script');
      s.async = true; s.src = url(p);
      document.head.appendChild(s);
    });
  });
}
