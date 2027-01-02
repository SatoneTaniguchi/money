// カードごとの「お得な使い方」（お金の画面のカード欄で、各カードの下に出す）。2027-01-02 時点の情報
// items: [店名, アイコンを取る公式サイトのドメイン, 内容, 終了日(任意)]
const CARD_PERKS = [
  { re:/三井住友カード/, note:"NLの場合。スマホのタッチ決済かモバイルオーダーが対象で、カード本体のタッチは対象外。商業施設内の店や1万円超は対象外のことがあります。2/1からたばこは上乗せ対象外", items:[
    ["セブン-イレブン","sej.co.jp","7%"],
    ["ローソン","lawson.co.jp","7%"],
    ["セイコーマート","seicomart.co.jp","7%"],
    ["ポプラ","poplar-cvs.co.jp","7%"],
    ["ミニストップ","ministop.co.jp","7%（1/31まで）","2027-01-31"],
    ["マクドナルド","mcdonalds.co.jp","7%"],
    ["モスバーガー","mos.jp","7%"],
    ["ケンタッキー","kfc.co.jp","7%"],
    ["吉野家","yoshinoya.com","7%"],
    ["サイゼリヤ","saizeriya.co.jp","7%"],
    ["すかいらーく（ガストなど）","skylark.co.jp","7%"],
    ["ドトール","doutor.co.jp","7%"],
  ]},
  { re:/楽天カード/, note:"ファミマは三井住友の7%の対象外なので、楽天ペイがおすすめ", items:[
    ["楽天市場","rakuten.co.jp","いつでも3倍"],
    ["楽天ペイ","pay.rakuten.co.jp","楽天カードからチャージして最大1.5%（月2回ポイントカード提示が条件）"],
    ["ファミリーマート","family.co.jp","楽天ペイで払う"],
  ]},
  { re:/ビック|ビュー/, note:"年1回使えば年会費無料", items:[
    ["モバイルSuica","jreast.co.jp","チャージで1.5%"],
    ["ビックカメラ","biccamera.com","チャージしたSuica払いで最大11.5%"],
  ]},
  { re:/メルカード/, note:"8日の条件（エントリーなど）はアプリで確認", items:[
    ["メルカリ","mercari.com","最大4%。毎月8日は+8%（上限300P）"],
  ]},
  { re:/JQ|エポス/, note:"", items:[
    ["マルイ","0101.co.jp","年4回の優待期間は10%オフ"],
    ["アミュプラザ","jrhakatacity.com","3〜10%オフ（館で違う）"],
  ]},
];
function cardPerksHtml(name, today){
  const p = CARD_PERKS.find(x=>x.re.test(String(name||"")));
  if(!p) return "";
  const items = p.items.filter(i=> !i[3] || !today || today <= i[3]);
  const icon = (i, size)=> '<span style="display:inline-flex;align-items:center;justify-content:center;flex:none;width:'+size+'px;height:'+size+'px;border:1px solid #ccc;border-radius:6px;background:#fff;color:#111;font-size:11px;font-weight:800;overflow:hidden">'
    + '<img src="https://www.google.com/s2/favicons?domain='+i[1]+'&sz=64" alt="" width="'+(size-6)+'" height="'+(size-6)+'" loading="lazy" referrerpolicy="no-referrer" onerror="this.replaceWith(\''+i[0].charAt(0)+'\')"></span>';
  return '<details class="card-perks" style="margin:-4px 4px 12px">'
    + '<summary style="cursor:pointer;display:flex;align-items:center;gap:4px;flex-wrap:wrap;font-size:12px;font-weight:700;padding:4px 0"><span style="margin-right:4px">お得な使い方 ▾</span>'
    + items.slice(0,6).map(i=>icon(i,24)).join("") + (items.length>6 ? '<span>+'+(items.length-6)+'</span>' : '') + '</summary>'
    + items.map(i=>'<div style="display:flex;align-items:center;gap:8px;margin-top:6px">'+icon(i,28)+'<div class="s" style="min-width:0"><b>'+i[0]+'</b>　'+i[2]+'</div></div>').join("")
    + (p.note ? '<div class="hint" style="margin-top:6px">'+p.note+'</div>' : '')
    + '</details>';
}
