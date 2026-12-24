/* life.js: light and depth on card art (life.css). Listens on the document, so every scene and card on any page takes part,
   also those written later. One frame at most per move; nothing runs while nothing moves. Reduce motion: does nothing. */
(function () {
  'use strict';
  const rm = matchMedia('(prefers-reduced-motion: reduce)'), fine = matchMedia('(hover: hover) and (pointer: fine)');
  const SCENE = '.scene-art, .art-scene', CARD = '.card-pic';

  /* 1 The foil runs once over a scene, when its picture is there and in view. */
  function foil(pic) {
    const box = pic.closest('.scene') || pic.closest('.art-scene'); if (!box || box._foil || rm.matches) return; box._foil = true;
    const run = () => { const f = document.createElement('i'); f.className = 'scene-foil is-run'; f.setAttribute('aria-hidden', 'true'); box.appendChild(f); setTimeout(() => f.remove(), 1800); };
    if (!window.IntersectionObserver) return run();
    const io = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) { io.disconnect(); run(); } }, { threshold: .35 }); io.observe(box);
  }
  document.addEventListener('load', e => { const t = e.target; if (t.tagName === 'IMG' && t.parentElement && t.parentElement.matches(SCENE)) foil(t); }, true);
  document.querySelectorAll('.scene-art > img, .art-scene > img').forEach(i => { if (i.complete && i.naturalWidth) foil(i); });

  /* Depth: the art of a scene drifts against the scroll, and with a pointer. At most 10 px; the crop leaves room for it. */
  let ask = 0, px = 0, py = 0;
  function drift() {
    ask = 0; if (rm.matches) return;
    document.querySelectorAll('.scene-art > img').forEach(img => {
      const r = img.parentElement.getBoundingClientRect(); if (r.bottom < 0 || r.top > innerHeight || !r.width) return;
      const t = Math.max(-1, Math.min(1, (r.top + r.height / 2 - innerHeight / 2) / innerHeight));
      img.style.setProperty('--ly', Math.max(-10, Math.min(0, -5 - t * 5 + py * 4)).toFixed(1)); img.style.setProperty('--lx', (px * -8).toFixed(1));
    });
  }
  const soon = () => { if (!ask) ask = requestAnimationFrame(drift); };
  addEventListener('scroll', soon, { passive: true });

  /* 2 A whole card under the pointer: it tilts and the light follows. Under a finger: the light runs over it once. */
  let held = null;
  const light = c => { if (!c.querySelector(':scope > .card-light')) { const l = document.createElement('i'); l.className = 'card-light'; l.setAttribute('aria-hidden', 'true'); c.appendChild(l); } };
  const drop = () => { if (held) { held.classList.remove('is-lifted'); held.style.removeProperty('--mx'); held.style.removeProperty('--my'); held = null; } };
  if (fine.matches) addEventListener('pointermove', e => {
    if (rm.matches) return;
    px = e.clientX / innerWidth - .5; py = e.clientY / innerHeight - .5; soon();
    const c = e.target.closest && e.target.closest(CARD);
    if (c !== held) { drop(); if (c) { held = c; light(c); c.classList.add('is-lifted'); } }
    if (held) { const r = held.getBoundingClientRect(); held.style.setProperty('--mx', ((e.clientX - r.left) / r.width).toFixed(3)); held.style.setProperty('--my', ((e.clientY - r.top) / r.height).toFixed(3)); }
  }, { passive: true });
  document.addEventListener('pointerleave', drop);
  document.addEventListener('pointerdown', e => {
    if (rm.matches || e.pointerType === 'mouse') return;
    const c = e.target.closest && e.target.closest(CARD); if (!c) return;
    light(c); c.classList.remove('is-swept'); void c.offsetWidth; c.classList.add('is-swept'); setTimeout(() => c.classList.remove('is-swept'), 700);
  }, { passive: true });
})();
