// クレカの締め日・支払日の計算（home.html と index2.html で共通。fiscal.js の後に読み込む）
// close: 締め日（0＝月末）／lag: 締めの月の何か月後に払うか／pay: 支払日／shift: 休日なら翌営業日
const CARD_CYCLES = [
  { re:/楽天カード/,   close:0,  lag:1, pay:27, shift:true,  early:/楽天(市場|ペイ|トラベル)/ },   // 早締め分は25日締め
  { re:/JQ|エポス/,    close:27, lag:1, pay:27, shift:true },
  { re:/三井住友カード/, close:0, lag:1, pay:26, shift:true },
  { re:/メルカード/,   close:0,  lag:1, pay:26, shift:false },
  { re:/ビック|ビュー/, close:0,  lag:2, pay:4,  shift:true },
];
const ymd = d => d.getUTCFullYear()+"-"+String(d.getUTCMonth()+1).padStart(2,"0")+"-"+String(d.getUTCDate()).padStart(2,"0");
const todayYmd = ()=>{ const t = new Date(); return ymd(new Date(Date.UTC(t.getFullYear(), t.getMonth(), t.getDate()))); };
const md = s => Number(s.slice(5,7))+"/"+Number(s.slice(8,10));
// 支払月 "YYYY-MM" の引き落とし日と利用期間
function cardCycle(c, payMonth){
  const [y,m] = payMonth.split("-").map(Number);
  const closeOf = (k, day)=> ymd(new Date(day ? Date.UTC(y, m-1-k, day) : Date.UTC(y, m-k, 0)));
  const next = (k, day)=> ymd(new Date(Date.parse(closeOf(k, day)) + 86400000));
  let d = new Date(Date.UTC(y, m-1, c.pay));
  while(c.shift && kjIsOff(d.getUTCFullYear(), d.getUTCMonth()+1, d.getUTCDate())) d = new Date(d.getTime() + 86400000);
  const r = { pay: ymd(d), start: next(c.lag+1, c.close), end: closeOf(c.lag, c.close) };
  if(c.early){ r.earlyStart = next(c.lag+1, 25); r.earlyEnd = closeOf(c.lag, 25); }
  return r;
}
const addMonth = (ym, n)=>{ const [y,m] = ym.split("-").map(Number); return ymd(new Date(Date.UTC(y, m-1+n, 1))).slice(0,7); };
function nextPayMonth(c){ const t = todayYmd(); let ym = addMonth(t.slice(0,7), -1); while(cardCycle(c, ym).pay < t) ym = addMonth(ym, 1); return ym; }
function inCycle(c, cy, date, memo){
  const d = String(date||"").slice(0,10);
  const early = c.early && c.early.test(memo||"");
  return d >= (early ? cy.earlyStart : cy.start) && d <= (early ? cy.earlyEnd : cy.end);
}
// getMonth(会計月) は、その月の明細の配列を返す
async function cardItemsFrom(name, c, cy, getMonth){
  const from = c.early ? cy.earlyStart : cy.start, months = [];
  for(let m = fiscalMonthOf(from); m <= fiscalMonthOf(cy.end); m = addMonth(m, 1)) months.push(m);
  const all = (await Promise.all(months.map(getMonth))).flat();
  return all.filter(t=> t.account === name && inCycle(c, cy, t.date, t.memo))
    .map(t=>({ ...t, signed: (t.kind||"").includes("収入") ? -t.amount : t.amount }))
    .sort((a,b)=> String(b.date).localeCompare(String(a.date)));
}
