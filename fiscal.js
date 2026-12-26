// 会計月の切り替え日（共通）。基本は26日。26日が土日祝なら、その直前の平日（給料日に合わせる）。
// 新しい月は「切り替え日」から始まる。Worker(worker.js)にも同じ中身を埋め込んでいる。変えるときは両方そろえる。
function kjNthMonday(y, m, n) { const f = new Date(Date.UTC(y, m - 1, 1)).getUTCDay(); return 1 + ((8 - f) % 7) + (n - 1) * 7; }
function kjHolidays(y) {
  const H = {}; const k = (m, d) => m * 100 + d;
  const add = (m, d) => { H[k(m, d)] = 1; };
  add(1, 1); add(1, kjNthMonday(y, 1, 2)); add(2, 11); add(2, 23);
  const c = 0.242194 * (y - 1980) - Math.floor((y - 1980) / 4);
  add(3, Math.floor(20.8431 + c)); add(4, 29); add(5, 3); add(5, 4); add(5, 5);
  add(7, kjNthMonday(y, 7, 3)); add(8, 11); add(9, kjNthMonday(y, 9, 3));
  add(9, Math.floor(23.2488 + c)); add(10, kjNthMonday(y, 10, 2)); add(11, 3); add(11, 23);
  const dow = (m, d) => new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  // 振替休日（日曜の祝日の次の、祝日でない日）
  Object.keys(H).map(Number).forEach((v) => {
    const m = Math.floor(v / 100), d = v % 100;
    if (dow(m, d) === 0) { let dd = d + 1; while (H[k(m, dd)]) dd++; H[k(m, dd)] = 1; }
  });
  // 国民の休日（祝日にはさまれた平日）
  for (let m = 1; m <= 12; m++) for (let d = 2; d <= 30; d++) {
    if (!H[k(m, d)] && H[k(m, d - 1)] && H[k(m, d + 1)] && dow(m, d) !== 0) H[k(m, d)] = 1;
  }
  return H;
}
function kjIsOff(y, m, d) {
  const w = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return w === 0 || w === 6 || !!kjHolidays(y)[m * 100 + d];
}
// y年m月の「切り替え日」（この日から翌月分の会計月が始まる）
function kjSwitchDay(y, m) { let d = 26; while (d > 1 && kjIsOff(y, m, d)) d--; return d; }
// 日付(YYYY-MM-DD)が属する会計月 "YYYY-MM"
function fiscalMonthOf(dateStr) {
  const [y, m, d] = dateStr.slice(0, 10).split("-").map(Number);
  let fy = y, fm = m;
  if (d >= kjSwitchDay(y, m)) { fm += 1; if (fm > 12) { fm = 1; fy += 1; } }
  return fy + "-" + String(fm).padStart(2, "0");
}
// 会計月 "YYYY-MM" の始まりの日・次の月の始まりの日（YYYY-MM-DD）
function fiscalStartDate(monthStr) {
  const [y, m] = monthStr.split("-").map(Number); let py = y, pm = m - 1; if (pm < 1) { pm = 12; py -= 1; }
  return py + "-" + String(pm).padStart(2, "0") + "-" + String(kjSwitchDay(py, pm)).padStart(2, "0");
}
function fiscalEndDate(monthStr) {
  const [y, m] = monthStr.split("-").map(Number);
  return y + "-" + String(m).padStart(2, "0") + "-" + String(kjSwitchDay(y, m)).padStart(2, "0");
}
if (typeof module !== "undefined") module.exports = { kjSwitchDay, fiscalMonthOf, fiscalStartDate, fiscalEndDate, kjIsOff };
