/* =====================================================================
   合言葉（くらしログ共通）
   Worker が「認証が必要（401）」と返したときだけ、合言葉を聞いて自動でやり直します。
   ・Worker に APP_PASSCODE を登録していないあいだは、何も起きません（今までどおり）。
   ・合言葉はこの端末の localStorage に保存され、家計簿・日記・1日の画面で共有されます。
   ・ヘッダー（X-App-Key）には日本語を直接入れられないので、URL エンコードして送ります。
   kurashi.html / index2.html / diary.html が読み込みます。
   ===================================================================== */
(function () {
  if (window.__kkAuth) return;
  window.__kkAuth = true;

  var PASS_KEY = 'kk_passcode';        // 保存した合言葉
  var HOSTS_KEY = 'kk_auth_hosts';     // 合言葉が必要だった Worker のホスト名
  var orig = window.fetch.bind(window);

  function load(key, def) { try { return JSON.parse(localStorage.getItem(key)) || def; } catch (e) { return def; } }
  function getPass() { try { return localStorage.getItem(PASS_KEY) || ''; } catch (e) { return ''; } }
  function setPass(v) { try { v ? localStorage.setItem(PASS_KEY, v) : localStorage.removeItem(PASS_KEY); } catch (e) {} }
  var needHosts = load(HOSTS_KEY, []);
  function markHost(h) {
    if (needHosts.indexOf(h) < 0) { needHosts.push(h); try { localStorage.setItem(HOSTS_KEY, JSON.stringify(needHosts)); } catch (e) {} }
  }
  function hostOf(input) {
    try { return new URL(typeof input === 'string' ? input : (input.url || String(input)), location.href).host; } catch (e) { return ''; }
  }

  // ---- 合言葉の入力ダイアログ（同時に複数の 401 が来ても 1 回だけ出す）----
  var asking = null;
  function ask(wrong) {
    if (asking) return asking;
    asking = new Promise(function (resolve) {
      var wrap = document.createElement('div');
      wrap.setAttribute('style', 'position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;background:rgba(36,57,77,.4);padding:24px;font-family:"Zen Maru Gothic",sans-serif');
      wrap.innerHTML =
        '<form style="width:100%;max-width:320px;background:#fff;border-radius:24px;padding:24px 22px;box-shadow:0 12px 40px rgba(49,152,210,.25);text-align:center;color:#24394d">' +
        '<div style="font-size:30px">🔒</div>' +
        '<div style="font-weight:700;font-size:17px;margin:6px 0 4px">合言葉を入力してね</div>' +
        '<div data-msg style="font-size:12px;color:#7a8fa1;line-height:1.6;margin-bottom:14px"></div>' +
        '<input type="password" autocomplete="current-password" style="width:100%;box-sizing:border-box;border:1.5px solid #dcebf5;border-radius:14px;padding:12px 14px;font-size:16px;font-family:inherit;outline:none;text-align:center">' +
        '<button type="submit" style="width:100%;margin-top:14px;border:0;border-radius:99px;padding:13px;font-size:15px;font-weight:700;font-family:inherit;color:#fff;background:#3198d2">OK</button>' +
        '<button type="button" data-later style="width:100%;margin-top:6px;border:0;background:none;padding:8px;font-size:12px;font-family:inherit;color:#7a8fa1">あとで</button>' +
        '</form>';
      wrap.querySelector('[data-msg]').textContent = wrong
        ? '合言葉が違うみたい。もう一度入力してね。'
        : 'はじめの1回だけ。この端末に保存されます。';
      var input = wrap.querySelector('input');
      function done(v) { wrap.remove(); asking = null; resolve(v); }
      wrap.querySelector('form').addEventListener('submit', function (e) { e.preventDefault(); done(input.value); });
      wrap.querySelector('[data-later]').addEventListener('click', function () { done(null); });
      (document.body || document.documentElement).appendChild(wrap);
      setTimeout(function () { input.focus(); }, 50);
    });
    return asking;
  }

  function withKey(input, init, pass) {
    var i = Object.assign({}, init || {});
    var h = new Headers(i.headers || (typeof input !== 'string' && input.headers) || undefined);
    if (pass) h.set('X-App-Key', encodeURIComponent(pass));
    i.headers = h;
    return i;
  }
  function send(input, init, pass) {
    var req = (typeof input === 'string' || !input.clone) ? input : input.clone();
    return orig(req, withKey(input, init, pass));
  }

  window.fetch = async function (input, init) {
    var host = hostOf(input);
    if (!/\.workers\.dev$/.test(host)) return orig(input, init);

    // すでに合言葉が必要と分かっている Worker には、最初から付けて送る
    var res = await send(input, init, needHosts.indexOf(host) >= 0 ? getPass() : '');
    if (res.status !== 401) return res;

    markHost(host);
    var pass = getPass(), tried = false;
    for (var n = 0; n < 3 && res.status === 401; n++) {
      if (!pass || tried) {
        pass = await ask(tried);            // 保存済みが違った・未保存 → 入力してもらう
        if (pass === null) return res;      // 「あとで」
        setPass(pass);
      }
      tried = true;
      res = await send(input, init, pass);
      if (res.status === 401) { setPass(''); pass = ''; }
    }
    return res;
  };
})();

/* =====================================================================
   設定の共有（AppPrefs）：端末ではなく Worker（Notion）に保存して、どの端末でも同じ設定にする
   ・AppPrefs.load(base) → 設定をまとめて取る（メモリ上だけに持つ。端末には保存しない）
   ・AppPrefs.set(base, key, value) → 1項目を保存（value:null で削除）
   ===================================================================== */
(function () {
  if (window.AppPrefs) return;
  var mem = null, loading = null;
  window.AppPrefs = {
    load: function (base) {
      if (mem) return Promise.resolve(mem);
      if (loading) return loading;
      loading = fetch(base + '/prefs?t=' + Date.now()).then(function (r) { return r.json(); })
        .then(function (d) { mem = d.prefs || {}; return mem; })
        .catch(function () { return {}; })
        .then(function (m) { loading = null; return m; });
      return loading;
    },
    set: function (base, key, value) {
      mem = mem || {};
      if (value === null || value === undefined) delete mem[key]; else mem[key] = value;
      return fetch(base + '/prefs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: key, value: value === undefined ? null : value }) })
        .then(function (r) { return r.json(); });
    }
  };
})();
