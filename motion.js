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

// 小さな動き：送信で紙ひこうきが飛ぶ／確定で粒がはじける／却下で首を振る
(function () {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches || !Element.prototype.animate) return;
  function bit(x, y, css, text, frames, ms) {
    var s = document.createElement('span');
    s.className = 'mv-bit'; s.textContent = text || ''; s.style.cssText = css;
    document.body.appendChild(s);
    var a = s.animate(frames.map(function (f) {
      return { transform: 'translate(' + (x + f[0]) + 'px,' + (y + f[1]) + 'px) translate(-50%,-50%) scale(' + f[2] + ')', opacity: f[3] };
    }), { duration: ms, easing: 'cubic-bezier(.22,.9,.3,1)', fill: 'forwards' });
    a.onfinish = function () { s.remove(); };
  }
  function burst(x, y) {
    var colors = ['#e6ff3d', '#111', '#ff9fb4', '#8fdcc3'];
    for (var i = 0; i < 12; i++) {
      var r = i / 12 * Math.PI * 2, d = i % 2 ? 44 : 64;
      bit(x, y, 'width:8px;height:8px;border-radius:50%;background:' + colors[i % 4], '', [[0, 0, 1, 1], [Math.cos(r) * d, Math.sin(r) * d, .2, 0]], 550);
    }
    bit(x, y, 'font-size:34px;font-weight:900;color:#111;text-shadow:0 0 6px #e6ff3d,0 0 12px #e6ff3d', '✓', [[0, 0, .3, 0], [0, -36, 1.2, 1], [0, -52, 1, 0]], 750);
  }
  function replay(el, name) {
    if (!el) return;
    el.classList.remove(name); void el.offsetWidth; el.classList.add(name);
    el.addEventListener('animationend', function () { el.classList.remove(name); }, { once: true });
  }
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('button');
    if (!b || b.disabled) return;
    var r = b.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    var act = b.closest('.act');
    if (b.id === 'twBtn' || b.id === 'sendBtn') {
      bit(x, y, 'font-size:26px;color:#111', '➤', [[0, 0, 1, 1], [-14, 6, .9, 1], [120, -190, 1.3, 0]], 750);
    } else if (act && b.classList.contains('ok')) {
      burst(x, y); replay(b.closest('.card'), 'mv-yes');
    } else if (act) {
      replay(b.closest('.card'), 'mv-shake');
    } else if (b.id === 'submitBtn') {
      burst(x, y);
    } else if (b.closest('#cPush')) {
      replay(b.closest('#cPush'), 'mv-shake');
    }
  }, true);
})();
