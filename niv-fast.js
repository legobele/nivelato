/* Prefetch same-origin pages on hover/touch so the next click is instant. */
(function () {
  if (!('connection' in navigator && navigator.connection.saveData)) {
    var seen = {};
    function pf(a) {
      if (!a || !a.href || a.origin !== location.origin || a.target === '_blank' || a.hasAttribute('download')) return;
      var u = a.href.split('#')[0];
      if (u === location.href.split('#')[0] || seen[u] || !/\.html$|\/$/.test(a.pathname)) return;
      seen[u] = 1;
      var l = document.createElement('link'); l.rel = 'prefetch'; l.href = u; l.as = 'document';
      document.head.appendChild(l);
    }
    function h(e) { pf(e.target.closest && e.target.closest('a[href]')); }
    document.addEventListener('mouseover', h, { passive: true });
    document.addEventListener('touchstart', h, { passive: true });
  }
})();
