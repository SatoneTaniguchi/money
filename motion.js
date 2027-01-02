// タブを切り替えた向きに中身がすべる／金額が数え上がる
(function () {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  var last = 0;
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('.tabs button[data-tab]');
    if (!b) return;
    var all = [].slice.call(b.parentNode.querySelectorAll('button[data-tab]')), i = all.indexOf(b);
    var box = document.getElementById('content');
    if (box && i !== last) {
      box.classList.remove('mv-left', 'mv-right'); void box.offsetWidth;
      box.classList.add(i > last ? 'mv-left' : 'mv-right');
    }
    last = i;
  }, true);

  function countUp(el) {
    var mo, raf = 0, target = el.textContent;
    function run() {
      var text = el.textContent, m = text.match(/^([^\d]*)([\d,]+)$/);
      cancelAnimationFrame(raf);
      var from = Number((target.match(/[\d,]+/) || ['0'])[0].replace(/,/g, ''));
      target = text;
      if (!m) return;
      var to = Number(m[2].replace(/,/g, '')), start = 0;
      if (from === to) return;
      function step(t) {
        start = start || t;
        var k = Math.min(1, (t - start) / 500), v = Math.round(from + (to - from) * (1 - Math.pow(1 - k, 3)));
        mo.disconnect();
        el.textContent = k < 1 ? m[1] + v.toLocaleString('ja-JP') : text;
        watch();
        if (k < 1) raf = requestAnimationFrame(step);
      }
      raf = requestAnimationFrame(step);
    }
    function watch() { mo.observe(el, { childList: true, characterData: true, subtree: true }); }
    mo = new MutationObserver(run);
    watch();
  }
  document.querySelectorAll('#s-income, #s-var, #s-fix, .used-v, .rem-v').forEach(countUp);
})();
