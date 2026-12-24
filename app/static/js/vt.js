/* vt.js: the shared element from a row or tile to the deck scene. Owned by the system keeper.
   Builders only write data-vt="deck" on the link that opens a deck. Names are given here, one pair at a time,
   so a duplicate name can never skip the whole move.
   Leaving: the picture nearest to the tapped link (.art, .card-pic or .scene-art) is named "deck-art" for this one navigation.
   Arriving: the deck scene carries data-vt-scene; its art takes the same name. 360 ms phone, 400 ms desktop, the emphasized curve (art.css).
   Reduce motion, or no cross-document view transitions: a plain page change. */
(function () {
  'use strict';
  var rm = matchMedia('(prefers-reduced-motion: reduce)');
  var KEY = 'mdVT', named = [];
  function clear() { named.forEach(function (e) { e.style.viewTransitionName = ''; }); named = []; }
  function pictureOf(link) {
    var row = link.closest('.item, .tile, .insight-slide, .slide, .podium-step, details, li') || link;
    return row.querySelector('.art, .card-pic, .scene-art');
  }
  document.addEventListener('click', function (e) {
    var link = e.target.closest && e.target.closest('a[data-vt="deck"]');
    if (!link || rm.matches || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
    clear();
    var pic = pictureOf(link);
    if (pic) { pic.style.viewTransitionName = 'deck-art'; named.push(pic); }
    try { sessionStorage.setItem(KEY, '1'); } catch (err) { /* private mode */ }
  }, true);
  addEventListener('pagereveal', function () {
    var on = false; try { on = sessionStorage.getItem(KEY) === '1'; sessionStorage.removeItem(KEY); } catch (err) { /* private mode */ }
    if (!on || rm.matches) return;
    var scene = document.querySelector('[data-vt-scene] .scene-art, [data-vt-scene]');
    if (scene) { scene.style.viewTransitionName = 'deck-art'; named.push(scene); setTimeout(clear, 900); }
  });
  addEventListener('pageshow', function (e) { if (e.persisted) clear(); });
  window.MetaVT = { clear: clear };
})();
