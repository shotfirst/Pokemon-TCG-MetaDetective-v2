/* Icons from /static/icons/ui.svg (@untitledui/icons, MIT). MetaScope.icon('copy') gives the svg as a string; MetaScope.icon('pin', 24, 'leading').
   Names: copy, edit, pin, share, image, cards, list, chevron-down, chevron-up, chevron-left, chevron-right, search, filter, close, plus, minus, arrow-left, arrow-right, arrow-up, arrow-down, trophy, check, grid, rows, settings, info, help, dots, download, link, star, users, calendar, refresh, trash, eye, alert, swords, chart, home. */
(function () {
  var M = window.MetaScope = window.MetaScope || {};
  var v = (document.currentScript && (document.currentScript.src.split('?v=')[1] || '')) || '';
  M.iconNames = ["copy","edit","pin","share","image","cards","list","chevron-down","chevron-up","chevron-left","chevron-right","search","filter","close","plus","minus","arrow-left","arrow-right","arrow-up","arrow-down","trophy","check","grid","rows","settings","info","help","dots","download","link","star","users","calendar","refresh","trash","eye","alert","swords","chart","home"];
  M.icon = function (name, size, slot) {
    size = size || 20;
    return '<svg data-icon' + (slot ? '="' + slot + '"' : '') + ' viewBox="0 0 24 24" width="' + size + '" height="' + size + '" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><use href="/static/icons/ui.svg' + (v ? '?v=' + v : '') + '#i-' + name + '"/></svg>';
  };
})();
