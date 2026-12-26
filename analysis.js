/* くらしログ 家計簿「分析」タブ
   Worker の /trend（月ごと・カテゴリごとの合計）から、収支の差・貯蓄率・推移・先月比・削れる候補などを計算して描く。
   計算（Analysis.compute）は画面に依存しない。描画（Analysis.html）は文字列を返すだけ。 */
(function (root) {
  "use strict";

  // 旧カテゴリ名 → 新カテゴリ名（過去の取引に古い名前が残っていても同じ箱に入れる）
  var ALIAS = { "美容品": "美容", "美容施術": "美容", "交際費": "交際・エンタメ", "エンタメ": "交際・エンタメ", "教育・教養": "自己投資", "こづかい": "給料" };
  // 使い道のグループ（貯めるための見方）
  var GROUPS = [
    { key: "fixed",   label: "固定費",       cats: ["固定費", "サブスク"],                       color: "#b9b4f5" },
    { key: "tax",     label: "税金・社会保険", cats: ["税金"],                                    color: "#e8c7a0" },
    { key: "var",     label: "生活費（変動）", cats: ["食費", "日用雑貨", "交通", "医療・保険"],    color: "#ffb98a" },
    { key: "self",    label: "自分に使う",    cats: ["美容", "衣服", "交際・エンタメ", "自己投資"], color: "#6cc1ea" },
    { key: "special", label: "特別費",        cats: ["特別費"],                                  color: "#ff9fb4" },
  ];
  var IGNORE = { "調節費用": 1, "NMD": 1, "立て替え": 1, "お金移動": 1 };   // 支出にも収入にも数えない
  var SELF_KEYS = {};   // カテゴリ名 → グループ
  GROUPS.forEach(function (g) { g.cats.forEach(function (c) { SELF_KEYS[c] = g.key; }); });

  function nm(n) { return ALIAS[n] || n; }
  function kindOf(k) {
    k = String(k || "").replace(/\s/g, "");
    if (k.indexOf("収入") >= 0) return "income";
    if (k.indexOf("固定費") >= 0) return "fixed";
    if (k.indexOf("支出") >= 0) return "var";
    return "other";
  }
  function yen(n) { n = Math.round(n || 0); return (n < 0 ? "-" : "") + "¥" + Math.abs(n).toLocaleString("ja-JP"); }
  function sgn(n) { n = Math.round(n || 0); return (n > 0 ? "+" : n < 0 ? "-" : "±") + "¥" + Math.abs(n).toLocaleString("ja-JP"); }
  function pct(a, b) { return b > 0 ? Math.round(a / b * 1000) / 10 : null; }
  function esc(x) { return String(x == null ? "" : x).replace(/[&<>"']/g, function (ch) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]; }); }

  function monthsBack(month, n) {   // month を含む直近 n か月（古い順）
    var y = +month.slice(0, 4), m = +month.slice(5, 7), out = [];
    for (var i = n - 1; i >= 0; i--) { var yy = y, mm = m - i; while (mm < 1) { mm += 12; yy--; } out.push(yy + "-" + (mm < 10 ? "0" : "") + mm); }
    return out;
  }

  // 1か月分の集計
  function oneMonth(mo, noBonus) {
    var r = { income: 0, expense: 0, invest: 0, saving: 0, tatekae: 0, groups: {}, cats: {}, subs: {}, n: mo ? mo.n : 0 };
    GROUPS.forEach(function (g) { r.groups[g.key] = 0; });
    r.groups.other = 0;
    var cats = (mo && mo.cats) || {};
    Object.keys(cats).forEach(function (raw) {
      var c = cats[raw], name = nm(raw), a = c.amount || 0, k = kindOf(c.kind);
      if (name === "投資") { r.invest += a; return; }
      if (name === "貯金") { r.saving += a; return; }
      if (name === "立て替え") { r.tatekae += a; return; }
      if (IGNORE[name]) return;
      if (k === "income") { r.income += a; return; }
      if (k !== "var" && k !== "fixed") return;
      r.expense += a;
      r.cats[name] = (r.cats[name] || 0) + a;
      var gk = SELF_KEYS[name] || "other";
      r.groups[gk] += a;
      Object.keys(c.subs || {}).forEach(function (s) {
        var key = name + "／" + (s || "（未分類）");
        r.subs[key] = (r.subs[key] || 0) + c.subs[s];
      });
    });
    var b = (mo && mo.bonus) || { income: 0, expense: 0 };
    r.bonusIncome = b.income; r.bonusExpense = b.expense;
    if (noBonus && (b.income || b.expense)) {
      r.income -= b.income; r.expense -= b.expense; r.groups.tax = Math.max(0, r.groups.tax - b.expense);
    }
    r.net = r.income - r.expense;
    r.cash = r.net - r.invest - r.saving;
    r.rate = r.income > 0 ? Math.round(r.net / r.income * 1000) / 10 : null;
    return r;
  }

  // trend: /trend の結果。month: 見ている会計月。todayInfo: {month, elapsed, total}（今月のときだけ）
  function compute(trend, month, todayInfo, noBonus) {
    var list = monthsBack(month, 6), series = list.map(function (m) { var o = oneMonth(trend.months[m], noBonus); o.month = m; return o; });
    var cur = series[series.length - 1], prev = series.length > 1 ? series[series.length - 2] : null;
    // 先月までの3か月平均（収入がある＝入力がそろっている月だけ）
    var past = series.slice(0, -1).filter(function (x) { return x.income > 0 || x.expense > 0; }).slice(-3);
    var avg = {};
    past.forEach(function (x) { Object.keys(x.cats).forEach(function (c) { avg[c] = (avg[c] || 0) + x.cats[c] / past.length; }); });
    var avgSub = {};
    past.forEach(function (x) { Object.keys(x.subs).forEach(function (c) { avgSub[c] = (avgSub[c] || 0) + x.subs[c] / past.length; }); });
    var catRows = {};
    Object.keys(cur.cats).concat(Object.keys(avg)).forEach(function (c) { catRows[c] = 1; });
    var rows = Object.keys(catRows).map(function (c) {
      var now = cur.cats[c] || 0, pv = prev ? (prev.cats[c] || 0) : 0, av = avg[c] || 0;
      return { name: c, now: now, prev: pv, avg: av, dPrev: now - pv, dAvg: now - av };
    }).sort(function (a, b) { return b.now - a.now; });
    // サブスク・固定費
    var subscr = [], fixedSubs = [];
    Object.keys(cur.subs).forEach(function (k) {
      if (k.indexOf("サブスク／") === 0) subscr.push([k.slice(5), cur.subs[k]]);
      if (k.indexOf("固定費／") === 0) fixedSubs.push([k.slice(4), cur.subs[k]]);
    });
    // 自分に使う・変動の中のサブ別トップ
    var cut = Object.keys(cur.subs).filter(function (k) {
      var c = k.split("／")[0]; return SELF_KEYS[c] === "self" || SELF_KEYS[c] === "var";
    }).map(function (k) { return { key: k, now: cur.subs[k], avg: avgSub[k] || 0 }; })
      .sort(function (a, b) { return b.now - a.now; }).slice(0, 6);
    // 今月のペース（変動費+自分に使う）
    var pace = null;
    if (todayInfo && todayInfo.month === month && todayInfo.elapsed > 0) {
      var spentLife = cur.groups.var + cur.groups.self;
      pace = { spent: spentLife, forecast: Math.round(spentLife / todayInfo.elapsed * todayInfo.total), elapsed: todayInfo.elapsed, total: todayInfo.total };
    }
    var res = { noBonus: !!noBonus, month: month, series: series, cur: cur, prev: prev, rows: rows, subscr: subscr, fixedSubs: fixedSubs, cut: cut, pace: pace, past: past.length };
    res.notes = insights(res);
    res.advice = advice(res);
    return res;
  }

  // 「どこを押さえるか」：使い方から、減らしやすい順に3つ選ぶ（AIは使わない・計算だけ）
  function advice(r) {
    var c = r.cur, picks = [], diag = [], disc = function (name) { var g = SELF_KEYS[name]; return g === "var" || g === "self"; };
    r.rows.forEach(function (x) {
      if (!disc(x.name) || x.now < 3000) return;
      var over = r.past && x.avg > 0 && x.now > x.avg * 1.15;
      var save = over ? x.now - x.avg : Math.round(x.now * 0.1 / 100) * 100;
      if (save < 500) return;
      var top = r.cut.filter(function (k) { return k.key.split("／")[0] === x.name; })[0];
      var why = over ? "ふだん（直近の平均）より " + sgn(x.dAvg) + " 多めです。まず平均に戻すところから。"
                     : (SELF_KEYS[x.name] === "self" ? "好きに使えるぶん、一番調整しやすい枠です。1割だけ控えるなら。" : "毎日の積み重ねで大きい枠です。1割だけ見直すなら。");
      if (top) why += " 中では「" + top.key.split("／")[1] + "」が " + yen(top.now) + "。";
      picks.push({ name: x.name, save: save, why: why, over: over });
    });
    var subTotal = r.subscr.reduce(function (t, x) { return t + x[1]; }, 0);
    var bigSub = r.subscr.slice().sort(function (a, b) { return b[1] - a[1]; })[0];
    if (bigSub && bigSub[1] >= 500) picks.push({ name: "サブスク「" + bigSub[0] + "」", save: bigSub[1], why: "今月 " + yen(bigSub[1]) + "。最近使っていなければ、解約か下のプランへ。サブスク全体は月 " + yen(subTotal) + "（年 " + yen(subTotal * 12) + "）。", over: false });
    picks.sort(function (a, b) { return b.save - a.save; });
    picks = picks.slice(0, 3);
    // 全体の診断（目安は一般的な家計の見方）
    if (c.income > 0) {
      if (c.rate != null) diag.push(c.rate >= 20 ? "貯蓄率 " + c.rate + "% は、目安の2割に届いていて良い水準です。"
        : c.rate >= 10 ? "貯蓄率は " + c.rate + "%。目安の2割まで、あと " + yen(Math.max(0, c.income * 0.2 - c.net)) + " です。"
        : "貯蓄率は " + c.rate + "% と低めです。まず下の「押さえどころ」から。");
      var fr = pct(c.groups.fixed, c.income);
      if (fr != null && fr > 35) diag.push("固定費が収入の " + fr + "%（目安は3〜4割）。通信・保険・サブスクは、一度見直すと毎月ずっと効きます。");
      var sr = pct(c.groups.self, c.income);
      if (sr != null && sr > 15) diag.push("「自分に使う」が収入の " + sr + "%。ここは気分で増えやすいので、月の上限を決めておくと安心です。");
    }
    if (r.pace && c.income > 0) {
      var left = c.income - c.groups.fixed - c.groups.tax - c.groups.special - r.pace.forecast;
      diag.push(left >= 0 ? "このペースだと月末に約 " + yen(left) + " 残る見込みです。" : "このペースだと月末に約 " + yen(-left) + " 足りなくなる見込みです。残りの日は変動費を控えめに。");
    }
    return { picks: picks, diag: diag };
  }

  function insights(r) {
    var n = [], c = r.cur, p = r.prev;
    if (c.income > 0) {
      n.push(c.net >= 0 ? "今月は収入より <b>" + yen(c.net) + "</b> 少なく使えています（貯蓄率 " + c.rate + "%）。" : "今月は収入より <b>" + yen(-c.net) + "</b> 多く使っています。");
    } else if (c.expense > 0) {
      n.push("今月は収入がまだ入っていないので、差額は出していません。");
    }
    if (p && p.expense > 0 && c.expense > 0) {
      var d = c.expense - p.expense;
      n.push("支出は先月より <b>" + sgn(d) + "</b>（" + (d >= 0 ? "増えました" : "減りました") + "）。");
    }
    var disc = function (x) { var g = SELF_KEYS[x.name]; return g === "var" || g === "self"; };
    var up = r.rows.filter(function (x) { return disc(x) && x.dAvg >= 3000 && x.avg > 0 && x.now >= x.avg * 1.3; }).sort(function (a, b) { return b.dAvg - a.dAvg; })[0];
    if (up) n.push("<b>" + esc(up.name) + "</b> が、ふだん（直近の平均）より " + sgn(up.dAvg) + " 多めです。");
    var down = r.rows.filter(function (x) { return disc(x) && x.dAvg <= -3000 && x.avg > 0; }).sort(function (a, b) { return a.dAvg - b.dAvg; })[0];
    if (down) n.push("<b>" + esc(down.name) + "</b> は、ふだんより " + sgn(down.dAvg) + " 少なく抑えられています。");
    if (r.pace && r.pace.spent > 0) n.push("今月のペースだと、生活費と自分に使う分は月末に約 <b>" + yen(r.pace.forecast) + "</b>（いま " + yen(r.pace.spent) + "）。");
    var sub = r.subscr.reduce(function (s, x) { return s + x[1]; }, 0);
    if (sub > 0) n.push("サブスクは月 " + yen(sub) + "、年にすると約 " + yen(sub * 12) + "。");
    if (c.invest > 0) n.push("投資に " + yen(c.invest) + " 回せています（支出には入れていません）。");
    return n;
  }

  // ---------- 描画（HTML文字列） ----------
  function card(inner, extra) { return '<div class="an-card"' + (extra ? ' ' + extra : '') + '>' + inner + '</div>'; }
  function h(t, sub) { return '<div class="an-h">' + esc(t) + (sub ? '<span>' + esc(sub) + '</span>' : '') + '</div>'; }
  function barRow(label, val, max, color, right) {
    var w = max > 0 ? Math.max(0, Math.min(100, val / max * 100)) : 0;
    return '<div class="an-row"><div class="an-rl"><span>' + esc(label) + '</span><span class="tabular">' + right + '</span></div><div class="cbar"><i style="width:' + w + '%;background:' + color + '"></i></div></div>';
  }


  // ---------- 「ひとこと」のグラフ版 ----------
  function visual(r) {
    var c = r.cur, p = r.prev, parts = [];
    var disc = function (n) { var g = SELF_KEYS[n]; return g === "var" || g === "self"; };
    // 見出し（いまの状態を1行で）
    var head, tone;
    if (c.income > 0) {
      if (c.net >= 0) { head = "いまのところ <b>" + yen(c.net) + "</b> 残せています"; tone = "good"; }
      else { head = "収入より <b>" + yen(-c.net) + "</b> 多く使っています"; tone = "bad"; }
    } else if (c.expense > 0) { head = "今月は <b>" + yen(c.expense) + "</b> 使いました（収入はまだ）"; tone = "mid"; }
    else { head = "今月はまだ支出がありません"; tone = "mid"; }
    parts.push('<div class="vz-head ' + tone + '">' + head + '</div>');

    // ① 先月との比較（横棒2本）
    if (p && p.expense > 0 && c.expense > 0) {
      var mx = Math.max(p.expense, c.expense), d = c.expense - p.expense;
      var mid = r.pace && r.pace.elapsed < r.pace.total;
      parts.push('<div class="vz-t">① 先月と比べると</div>'
        + vbar("先月", p.expense, mx, "#c9ccd6", yen(p.expense))
        + vbar("今月", c.expense, mx, d > 0 ? "var(--over)" : "var(--green)", yen(c.expense) + ' <i class="vz-d" style="color:' + (d > 0 ? "var(--over)" : "var(--green)") + '">' + sgn(d) + '</i>')
        + '<div class="vz-a">' + (mid ? "月の途中（" + r.pace.elapsed + "/" + r.pace.total + "日）なので、これから増えます。" : (d > 0 ? "先月より増えています。下の②で、増えた所から戻すと早いです。" : "先月より抑えられています。この調子で。")) + '</div>');
    }

    // ② ふだんとの差（左＝少ない／右＝多い の中央線グラフ）
    var dv = r.rows.filter(function (x) { return disc(x.name) && x.avg > 0 && (x.now || x.avg); })
      .sort(function (a, b) { return Math.abs(b.dAvg) - Math.abs(a.dAvg); }).slice(0, 5);
    if (dv.length) {
      var dm = Math.max.apply(null, dv.map(function (x) { return Math.abs(x.dAvg); }).concat([1]));
      parts.push('<div class="vz-t">② ふだん（直近の平均）との差</div><div class="vz-ax"><span>← 少ない</span><span>多い →</span></div>'
        + dv.map(function (x) {
            var w = Math.round(Math.abs(x.dAvg) / dm * 100) / 2, up = x.dAvg > 0;
            return '<div class="vz-dv"><div class="nm">' + esc(x.name) + '</div><div class="tr"><i class="c"></i>'
              + '<i class="b" style="' + (up ? "left:50%;" : "right:50%;") + 'width:' + w + '%;background:' + (up ? "var(--over)" : "var(--green)") + '"></i></div>'
              + '<div class="vl tabular" style="color:' + (up ? "var(--over)" : "var(--green)") + '">' + sgn(x.dAvg) + '</div></div>';
          }).join("")
        + '<div class="vz-a">' + (function () {
            var up = dv.filter(function (x) { return x.dAvg >= 1000; })[0];
            if (up) return "<b>" + esc(up.name) + "</b> が一番多め。ふだんに戻すと <b>" + yen(up.dAvg) + "</b> 浮きます。" + (up.name === "交際・エンタメ" ? "人と会う分は大事なので、食事以外の遊びで調整を。" : "");
            return "どれもふだん並みか、少なめです。";
          })() + '</div>');
    }

    // ③ 月末ペース（進み具合の棒）
    if (r.pace && r.pace.spent > 0) {
      var pc = r.pace, mx3 = Math.max(pc.forecast, pc.spent, 1), left = c.income > 0 ? c.income - c.groups.fixed - c.groups.tax - c.groups.special - pc.forecast : null;
      parts.push('<div class="vz-t">③ このペースだと月末は</div>'
        + '<div class="vz-pace"><i class="now" style="width:' + (pc.spent / mx3 * 100) + '%"></i><i class="fc" style="width:' + (pc.forecast / mx3 * 100) + '%"></i></div>'
        + '<div class="vz-ax"><span>いま <b class="tabular">' + yen(pc.spent) + '</b></span><span>月末の見込み <b class="tabular">' + yen(pc.forecast) + '</b></span></div>'
        + '<div class="vz-a">' + (left == null ? "生活費と自分に使う分の予測です。" : left >= 0 ? "このまま行くと月末に約 <b>" + yen(left) + "</b> 残る見込みです。" : "このまま行くと約 <b>" + yen(-left) + "</b> 足りなくなりそう。残りの日は変動費を控えめに。") + '</div>');
    }
    return parts.join("");
  }
  function vbar(label, v, mx, color, right) {
    return '<div class="vz-b"><span class="l">' + esc(label) + '</span><div class="tr"><i style="width:' + Math.max(2, v / mx * 100) + '%;background:' + color + '"></i></div><span class="r tabular">' + right + '</span></div>';
  }

  function html(r, goal) {
    var c = r.cur, out = [];
    // 賞与の切り替え
    var hasBonus = r.series.some(function (x) { return x.bonusIncome > 0; });
    if (hasBonus) out.push('<div class="an-card" style="display:flex;justify-content:space-between;align-items:center;gap:8px"><div><b>賞与を除いて見る</b><div class="an-foot" style="margin-top:2px">賞与と、その税金・社会保険を除くと、ふだんの月と比べやすくなります</div></div><button id="anBonus" class="an-tg' + (r.noBonus ? ' on' : '') + '">' + (r.noBonus ? "除いている" : "含めている") + '</button></div>');
    // ひとこと：文章を並べず、グラフ3つ＋ひと言アドバイスで見せる
    out.push(card(h("ひとこと", "グラフでひと目で") + visual(r)));
    // 押さえどころ（アドバイス）
    var ad = r.advice;
    if (ad && (ad.picks.length || ad.diag.length)) {
      out.push(card(h("押さえどころ", "使い方からの提案")
        + ad.picks.map(function (x, i) {
            return '<div class="an-pick"><div class="no">' + (i + 1) + '</div><div class="bd"><div class="nm">' + esc(x.name)
              + (x.over ? '<span class="tg">ふだんより多め</span>' : '') + '</div><div class="sv">月 <b class="tabular">' + yen(x.save) + '</b> ・年 <b class="tabular">' + yen(x.save * 12) + '</b> 浮く目安</div><div class="ws">' + esc(x.why) + '</div></div></div>';
          }).join("")
        + (ad.picks.length ? '' : '<div class="an-foot">いま優先して減らす候補は見つかりませんでした。</div>')
        + (ad.diag.length ? '<ul class="an-notes" style="margin-top:10px">' + ad.diag.map(function (t) { return "<li>" + esc(t) + "</li>"; }).join("") + '</ul>' : '')
        + '<div class="an-foot">浮く目安は「ふだんより多い分」か「その枠の1割」で計算しています。目安の割合は一般的な家計の見方です。</div>'));
    }
    // 今月のまとめ
    var rateTxt = c.rate == null ? "—" : c.rate + "%";
    out.push(card(h("今月の収支", r.month)
      + '<div class="an-grid">'
      + '<div><div class="l">収入</div><div class="v tabular" style="color:var(--green)">' + yen(c.income) + '</div></div>'
      + '<div><div class="l">支出</div><div class="v tabular" style="color:var(--red)">' + yen(c.expense) + '</div></div>'
      + '<div><div class="l">差額（収入−支出）</div><div class="v tabular" style="color:' + (c.net >= 0 ? "var(--green)" : "var(--over)") + '">' + (c.income > 0 ? sgn(c.net) : "—") + '</div></div>'
      + '<div><div class="l">貯蓄率</div><div class="v tabular">' + rateTxt + '</div></div>'
      + '</div>'));
    // お金の流れ
    if (c.income > 0) {
      var rows = [
        ["収入", c.income, "var(--green)"],
        ["　税金・社会保険", -c.groups.tax, "#e8c7a0"],
        ["　固定費（家賃・通信・サブスクなど）", -c.groups.fixed, "#b9b4f5"],
        ["　生活費（食費・日用品・交通・医療）", -c.groups.var, "#ffb98a"],
        ["　自分に使う（美容・衣服・交際・自己投資）", -c.groups.self, "#6cc1ea"],
        ["　特別費", -c.groups.special, "#ff9fb4"],
      ];
      if (c.groups.other) rows.push(["　その他の支出", -c.groups.other, "#c5d3a3"]);
      rows.push(["＝ 差額", c.net, c.net >= 0 ? "var(--green)" : "var(--over)"]);
      rows.push(["　うち投資に回した額", -c.invest, "#8fdcc3"]);
      if (c.saving) rows.push(["　うち貯金に回した額", -c.saving, "#8fdcc3"]);
      rows.push(["＝ 現金で手元に残る額", c.cash, c.cash >= 0 ? "var(--green)" : "var(--over)"]);
      out.push(card(h("お金の流れ", "収入からどこへ行ったか")
        + rows.map(function (x) { return '<div class="an-flow"><span>' + esc(x[0]) + '</span><span class="tabular" style="color:' + x[2] + '">' + (x[1] < 0 ? "-" : "") + yen(Math.abs(x[1])) + '</span></div>'; }).join("")));
    }
    // 支出の内訳（ドーナツ）と、使い道別の推移（積み上げ）
    if (c.expense > 0) out.push(card(h("支出の内訳", "今月 " + yen(c.expense)) + '<div style="position:relative;height:220px"><canvas id="anDonut"></canvas><div class="an-dc"><div class="l">支出</div><div class="v tabular">' + yen(c.expense) + '</div></div></div>'));
    out.push(card(h("使い道別の推移", "6か月") + '<div style="position:relative;height:200px"><canvas id="anStack"></canvas></div>'));
    // 推移
    out.push(card(h("6か月の推移", "収入と支出") + '<div style="position:relative;height:190px"><canvas id="anTrend"></canvas></div>'
      + '<div class="an-table"><div class="th"><span>月</span><span>収入</span><span>支出</span><span>差額</span><span>貯蓄率</span></div>'
      + r.series.slice().reverse().map(function (x) {
          return '<div><span>' + x.month.slice(2) + '</span><span class="tabular">' + (x.income ? yen(x.income) : "—") + '</span><span class="tabular">' + yen(x.expense) + '</span><span class="tabular" style="color:' + (x.income && x.net < 0 ? "var(--over)" : "inherit") + '">' + (x.income ? sgn(x.net) : "—") + '</span><span class="tabular">' + (x.rate == null ? "—" : x.rate + "%") + '</span></div>';
        }).join("") + '</div>'
      + '<div class="an-foot">収入が入っていない月は、差額と貯蓄率を出していません。</div>'));
    // 使い道の割合
    var gmax = Math.max.apply(null, GROUPS.map(function (g) { return c.groups[g.key]; }).concat([1]));
    out.push(card(h("使い道の割合", c.income > 0 ? "収入に対する割合" : "支出に対する割合")
      + GROUPS.map(function (g) {
          var v = c.groups[g.key], base = c.income > 0 ? c.income : c.expense;
          return barRow(g.label, v, gmax, g.color, yen(v) + ' <span class="an-p">' + (pct(v, base) == null ? "—" : pct(v, base) + "%") + '</span>');
        }).join("")));
    // 先月・平均との比較
    var cmp = r.rows.filter(function (x) { return x.now || x.prev || x.avg; });
    out.push(card(h("カテゴリ別の変化", "先月比 / 直近" + (r.past || 0) + "か月の平均比")
      + '<div class="an-table"><div class="th"><span>カテゴリ</span><span>今月</span><span>先月比</span><span>平均比</span></div>'
      + cmp.map(function (x) {
          function col(d) { return d >= 3000 ? "var(--over)" : d <= -3000 ? "var(--green)" : "inherit"; }
          return '<div><span>' + esc(x.name) + '</span><span class="tabular">' + yen(x.now) + '</span><span class="tabular" style="color:' + col(x.dPrev) + '">' + sgn(x.dPrev) + '</span><span class="tabular" style="color:' + col(x.dAvg) + '">' + (r.past ? sgn(x.dAvg) : "—") + '</span></div>';
        }).join("") + '</div><div class="an-foot">±3,000円以上の差は色を付けています（赤は増えた、緑は減った）。</div>'));
    // 削れる候補
    var subTotal = r.subscr.reduce(function (s, x) { return s + x[1]; }, 0);
    var fixTotal = c.groups.fixed;
    var cutHtml = '<div class="an-flow"><span>固定費（サブスク込み）</span><span class="tabular">' + yen(fixTotal) + ' / 月（年 ' + yen(fixTotal * 12) + '）</span></div>'
      + '<div class="an-flow"><span>うちサブスク</span><span class="tabular">' + yen(subTotal) + ' / 月（年 ' + yen(subTotal * 12) + '）</span></div>'
      + r.subscr.sort(function (a, b) { return b[1] - a[1]; }).map(function (x) { return '<div class="an-flow sm"><span>　' + esc(x[0]) + '</span><span class="tabular">' + yen(x[1]) + '</span></div>'; }).join("")
      + '<div class="an-sub">今月の使い道のトップ（ふだんとの差つき）</div>'
      + r.cut.map(function (x) {
          var d = x.now - x.avg;
          return '<div class="an-flow sm"><span>' + esc(x.key.replace("／", " / ")) + '</span><span class="tabular">' + yen(x.now) + (r.past && x.avg ? ' <i style="color:' + (d >= 3000 ? "var(--over)" : d <= -3000 ? "var(--green)" : "var(--mute)") + ';font-style:normal">(' + sgn(d) + ')</i>' : "") + '</span></div>';
        }).join("");
    out.push(card(h("削れる候補を探す", "毎月かかる費用と、大きい使い道") + cutHtml));
    // 月末ペース
    if (r.pace) {
      out.push(card(h("今月のペース", "経過 " + r.pace.elapsed + " / " + r.pace.total + " 日")
        + '<div class="an-flow"><span>生活費＋自分に使う（いまの合計）</span><span class="tabular">' + yen(r.pace.spent) + '</span></div>'
        + '<div class="an-flow"><span>このペースの月末予測</span><span class="tabular"><b>' + yen(r.pace.forecast) + '</b></span></div>'
        + (c.income > 0 ? '<div class="an-flow"><span>予測の差額（収入−固定費−税金−予測）</span><span class="tabular">' + sgn(c.income - c.groups.fixed - c.groups.tax - c.groups.special - r.pace.forecast) + '</span></div>' : "")));
    }
    // 貯金目標
    var g = goal || 0, gh = h("貯金の目標", "毎月いくら残したいか")
      + '<div class="an-goal"><input id="anGoal" type="number" inputmode="numeric" placeholder="例 50000" value="' + (g || "") + '"><button id="anGoalSet">決める</button></div>';
    if (g > 0) {
      var got = c.net, ach = Math.max(0, Math.min(100, got / g * 100));
      gh += barRow("今月の差額（収入−支出）", got, g, got >= g ? "var(--green)" : "var(--brand-l)", yen(got) + ' <span class="an-p">/ ' + yen(g) + "（" + Math.round(ach) + "%）</span>")
        + '<div class="an-foot">この目標を続けると、1年で ' + yen(g * 12) + '。いま達成した月は ' + r.series.filter(function (x) { return x.income > 0 && x.net >= g; }).length + ' / ' + r.series.filter(function (x) { return x.income > 0; }).length + ' か月です。</div>';
    }
    out.push(card(gh));
    return out.join("");
  }

  var CSS = ".an-card{background:var(--paper);border:1px solid var(--line);border-radius:16px;padding:14px;margin:10px 0}"
    + ".an-h{font-weight:700;color:var(--ink);margin-bottom:8px;display:flex;justify-content:space-between;align-items:baseline}.an-h span{font-weight:400;font-size:11px;color:var(--mute)}"
    + ".an-pick{display:flex;gap:12px;padding:10px 0;border-bottom:1px solid var(--line2)}.an-pick:last-of-type{border-bottom:0}"
    + ".an-pick .no{flex:none;width:26px;height:26px;border-radius:50%;background:var(--navy,#3a4a63);color:#fff;font-weight:800;font-size:13px;display:flex;align-items:center;justify-content:center}"
    + ".an-pick .nm{font-weight:700;font-size:14px}.an-pick .tg{font-size:10px;font-weight:700;color:#b7791f;background:#fdf1dc;border-radius:99px;padding:1px 7px;margin-left:6px;vertical-align:1px}"
    + ".an-pick .sv{font-size:12.5px;margin-top:3px;color:var(--ink2)}.an-pick .sv b{color:var(--green)}.an-pick .ws{font-size:12px;color:var(--mute);margin-top:3px;line-height:1.6}"
    + ".an-dc{position:absolute;left:0;right:0;top:50%;transform:translateY(-50%);text-align:center;pointer-events:none}.an-dc .l{font-size:11px;color:var(--mute)}.an-dc .v{font-size:20px;font-weight:800}"
    + ".vz-head{font-size:16px;line-height:1.5;padding:10px 12px;border-radius:12px;margin-bottom:6px}.vz-head.good{background:#e3f6ea}.vz-head.bad{background:#fde6e6}.vz-head.mid{background:#f0f1f5}.vz-head b{font-size:19px}"
    + ".vz-t{font-weight:700;font-size:13px;margin:14px 0 6px}.vz-a{font-size:12.5px;color:var(--ink2);background:#f6f7fb;border-radius:10px;padding:8px 10px;margin-top:8px;line-height:1.6}.vz-a b{color:var(--ink)}"
    + ".vz-b{display:grid;grid-template-columns:34px 1fr auto;gap:8px;align-items:center;margin:5px 0;font-size:12px}.vz-b .tr{height:14px;background:#eef0f5;border-radius:99px;overflow:hidden}.vz-b .tr i{display:block;height:100%;border-radius:99px}.vz-d{font-style:normal;font-size:11px;margin-left:4px}"
    + ".vz-ax{display:flex;justify-content:space-between;font-size:11px;color:var(--mute);margin:2px 0}"
    + ".vz-dv{display:grid;grid-template-columns:76px 1fr 64px;gap:6px;align-items:center;margin:5px 0;font-size:12px}.vz-dv .tr{position:relative;height:14px;background:#eef0f5;border-radius:99px}.vz-dv .tr .c{position:absolute;left:50%;top:-2px;bottom:-2px;width:2px;background:#9aa0b0}.vz-dv .tr .b{position:absolute;top:0;bottom:0;border-radius:99px}.vz-dv .vl{text-align:right;font-weight:700}"
    + ".vz-pace{position:relative;height:18px;background:#eef0f5;border-radius:99px;overflow:hidden}.vz-pace i{position:absolute;left:0;top:0;bottom:0;border-radius:99px}.vz-pace .fc{background:repeating-linear-gradient(45deg,#ffd9a8,#ffd9a8 6px,#ffe9cc 6px,#ffe9cc 12px)}.vz-pace .now{background:#ff9a3c;z-index:1}"
    + ".an-notes{margin:0;padding-left:18px;color:var(--ink2);font-size:13px;line-height:1.7}.an-notes b{color:var(--brand-d)}"
    + ".an-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}.an-grid .l{font-size:11px;color:var(--mute)}.an-grid .v{font-size:18px;font-weight:700}"
    + ".an-flow{display:flex;justify-content:space-between;gap:8px;padding:6px 0;border-bottom:1px solid var(--line2);font-size:13px}.an-flow.sm{font-size:12px;color:var(--ink2)}"
    + ".an-row{margin:8px 0}.an-rl{display:flex;justify-content:space-between;font-size:13px;margin-bottom:3px}.an-p{color:var(--mute);font-size:11px;margin-left:4px}"
    + ".an-table>div{display:grid;grid-template-columns:1.1fr 1fr 1fr 1fr;gap:4px;font-size:12px;padding:5px 0;border-bottom:1px solid var(--line2)}.an-table .th{color:var(--mute);font-size:11px}.an-table>div span:not(:first-child){text-align:right}"
    + ".an-foot{font-size:11px;color:var(--mute);margin-top:6px}.an-sub{font-size:12px;color:var(--mute);margin:10px 0 2px}"
    + ".an-tg{border:2px solid #111;border-radius:99px;background:#fff;color:#111;font-weight:800;padding:6px 12px;white-space:nowrap}.an-tg.on{background:var(--yellow,#e6ff3d)}"
    + ".an-goal{display:flex;gap:8px;margin-bottom:6px}.an-goal input{flex:1;border:1px solid var(--line);border-radius:10px;padding:8px;font-size:14px;background:var(--cream);color:var(--ink)}.an-goal button{border:0;border-radius:10px;background:var(--brand);color:#fff;padding:8px 14px}";

  root.Analysis = { compute: compute, html: html, css: CSS, monthsBack: monthsBack, yen: yen, GROUPS: GROUPS };
  if (typeof module !== "undefined") module.exports = root.Analysis;
})(typeof window !== "undefined" ? window : globalThis);
