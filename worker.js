// ============================================================
//  Notion 家計簿 Worker  （Cloudflare Workers）
//  Cloudflare 上の Worker「dry-shadow-b5c5」のコードを GitHub に保存したもの。
//  必要な環境変数：NOTION_TOKEN / DB_TX / DB_MONTH / DB_CATEGORY / DB_ACCOUNT / DEFAULT_BUDGET
//  ★追加：DB_BILLS（固定費・サブスクDBのID）/ GEMINI_API_KEY（スクショ解析）
//  ★追加：DB_IMPORTLOG（取込記録DBのID）
//  ★統合：日記・つぶやきもこの Worker で受ける。Secret：NOTION_TWEET_KEY / NOTION_DIARY_KEY
//  ★取り込み窓口 /inbox：Secret INBOX_KEY（書き込み専用）。取引候補DBのID は DB_INBOX（未設定なら組み込みの値）
// ============================================================

const NOTION_VERSION = "2022-06-28";

const P = {
  date:    "(A)日付",
  amount:  "(A)金額",
  category:"(B)カテゴリー",
  subcat:  "(B)サブカテゴリー",   // ← 追加
  month:   "(C)月",
  accOut:  "(C)口座（出金）",
  accIn:   "(C)口座（入金）",
  budget:  "(A)予算",
  kind:    "収支種類",
};
// サブカテゴリ（親 → サブ）。アプリ表示とAI判定の両方で使う
const SUBCATS = {
  "食費":        ["スーパー","コンビニ","外食","カフェ","テイクアウト","お菓子・飲み物"],
  "日用雑貨":    ["消耗品","生活雑貨","日用ケア用品","100円ショップ"],
  "交通":        ["電車・バス","タクシー","新幹線・飛行機","クルマ"],
  "医療・保険":  ["病院・歯医者","薬・ドラッグストア"],
  "美容":        ["クリニック","美容院・サロン","スキンケア","ヘアケア・ボディケア","コスメ","サプリ"],
  "衣服":        ["服","靴・バッグ","下着・靴下","アクセサリー"],
  "交際・エンタメ": ["食事・飲み会","遊び・レジャー","チケット・映画","趣味・ゲーム","本・マンガ","プレゼント"],
  "自己投資":    ["勉強・講座","資格・本"],
  "固定費":      ["家賃","電気代","ガス代","水道費","通信費","保険料","手数料・年会費"],
  "サブスク":    ["動画・音楽","ツール・アプリ"],
  "税金":        ["所得税","住民税","健康保険","厚生年金","雇用保険","介護保険","その他控除"],
  "特別費":      ["旅行・帰省","家電・家具","冠婚葬祭","引っ越し・手続き"],
  "立て替え":    ["会社への立替","友人への立替","返してもらった分"],
  "投資":        ["積立(カード払い)","積立(NISA)","積立(iDeCo)","買付","売却・戻り","配当"],
  "貯金":        ["貯金","お金移動"],
  "給料":        ["給料","賞与","こづかい・その他"],
};
// 2026-12 のカテゴリ整理で名前が変わった／まとまったもの。古い名前で来ても新しい名前に直して受け付ける（人・AI・過去の学習のどれでも）
const CAT_ALIAS = {
  "美容施術": { cat: "美容", subs: {} },
  "美容品": { cat: "美容", subs: { "メイク": "コスメ", "スキンケア・ヘアケア": "スキンケア", "美容ツール": "コスメ" }, def: "スキンケア" },
  "交際費": { cat: "交際・エンタメ", subs: { "友人との食事": "食事・飲み会", "プレゼント": "プレゼント", "交際イベント": "遊び・レジャー" } },
  "エンタメ": { cat: "交際・エンタメ", subs: { "ゲーム・趣味": "趣味・ゲーム", "チケット・映画": "チケット・映画", "エンタメ本": "本・マンガ" } },
  "教育・教養": { cat: "自己投資", subs: { "教養本・書籍": "資格・本", "勉強・レッスン": "勉強・講座" } },
  "こづかい": { cat: "給料", subs: {}, def: "こづかい・その他" },
};
const SUB_ALIAS = {   // 親は同じで、サブの名前だけ変わったもの／親ごと移ったもの
  "サブスク": { "エンタメサブスク": "動画・音楽", "ツール・アプリサブスク": "ツール・アプリ" },
  "医療・保険": { "医療の薬": "薬・ドラッグストア", "保険": ["固定費", "保険料"] },
  "衣服": { "ファッション小物": "アクセサリー" },
  "税金": { "税金": "その他控除" },
};
function normCat(cat, sub) {
  let c = cat || "", s = sub || "";
  const a = CAT_ALIAS[c];
  if (a) {
    if (a.subs[s]) s = a.subs[s];
    else if (!(SUBCATS[a.cat] || []).includes(s)) s = a.def || "";
    c = a.cat;
  }
  const b = (SUB_ALIAS[c] || {})[s];
  if (Array.isArray(b)) { c = b[0]; s = b[1]; } else if (b) s = b;
  return { category: c, subcategory: s };
}
// 使われなくなった旧カテゴリ（過去の取引には残る）。選択肢には出さない
const HIDDEN_CATS = new Set(["美容品", "エンタメ", "調節費用", "NMD", "こづかい"]);
const SUB_PARENT = {};
for (const [p, subs] of Object.entries(SUBCATS)) for (const s of subs) SUB_PARENT[s] = p;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-App-Key, X-Inbox-Key",
};


// ---------- 合言葉による認証（任意）----------
// Cloudflare の Secret に APP_PASSCODE を登録すると、すべてのリクエストに合言葉（X-App-Key ヘッダー）が必要になる。
// 未登録のあいだは、今までどおり誰でもアクセスできる（先にコードだけ更新しても壊れない）。
//   登録：npx wrangler secret put APP_PASSCODE
async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}
async function authOk(request, env) {
  if (!env.APP_PASSCODE) return true;
  // ヘッダーには日本語を直接入れられないので、アプリは合言葉を URL エンコードして送ってくる
  let given = request.headers.get("X-App-Key") || "";
  try { given = decodeURIComponent(given); } catch (e) { /* そのまま比較 */ }
  const a = await sha256(given), b = await sha256(String(env.APP_PASSCODE));
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];   // 長さ・内容に依らず一定時間で比較
  return diff === 0;
}

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...CORS },
  });

async function notion(env, path, method = "GET", body) {
  let res;
  for (let attempt = 0; attempt < 4; attempt++) {   // Notionの回数制限(429)は少し待ってやり直す（まとめて取り込むと出る）
    res = await fetch(`https://api.notion.com/v1/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${env.NOTION_TOKEN}`,
        "Notion-Version": NOTION_VERSION,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status !== 429) break;
    const wait = Math.min(3000, (Number(res.headers.get("Retry-After")) || 1) * 1000);
    await new Promise((r) => setTimeout(r, wait));
  }
  const data = await res.json();
  if (!res.ok) throw new Error(`Notion(${res.status}): ${data.message || "error"}`);
  return data;
}

const schemaMemo = new Map();   // 列名の調べ直しを減らす（Notionへの呼び出しが減って速くなる）
async function getTitleProp(env, dbId) {
  const mk = "title:" + dbId;
  if (schemaMemo.has(mk)) return schemaMemo.get(mk);
  const db = await notion(env, `databases/${dbId}`);
  for (const [name, prop] of Object.entries(db.properties)) {
    if (prop.type === "title") { schemaMemo.set(mk, name); return name; }
  }
  throw new Error("title property not found in " + dbId);
}

// 表記ゆれ（全角/半角カッコ・空白）を吸収
function normName(s) {
  return (s || "").replace(/（/g, "(").replace(/）/g, ")").replace(/\s/g, "");
}

// 「(A)日付」を名前で狙い撃ち。"最終更新日時"のような last_edited_time / created_time は除外
async function findDateProp(env, dbId) {
  const mk = "date:" + dbId;
  if (schemaMemo.has(mk)) return schemaMemo.get(mk);
  const db = await notion(env, `databases/${dbId}`);
  const target = normName(P.date);
  // ① 名前が (A)日付 に一致する、本物のDate列を最優先
  for (const [name, prop] of Object.entries(db.properties)) {
    if (prop.type === "date" && normName(name) === target) { schemaMemo.set(mk, name); return name; }
  }
  // ② それ以外で、編集日時/作成日時を除いた最初のDate列
  for (const [name, prop] of Object.entries(db.properties)) {
    if (prop.type === "date") { schemaMemo.set(mk, name); return name; }
  }
  throw new Error("date property not found in " + dbId);
}

async function queryAll(env, dbId, filter) {
  let results = [];
  let cursor;
  do {
    const body = { page_size: 100 };
    if (filter) body.filter = filter;
    if (cursor) body.start_cursor = cursor;
    const data = await notion(env, `databases/${dbId}/query`, "POST", body);
    results = results.concat(data.results);
    cursor = data.has_more ? data.next_cursor : undefined;
  } while (cursor);
  return results;
}

const cache = { cat: null, acc: null, ts: 0 };
const CACHE_MS = 60 * 1000;
function freshCache() { return cache.ts && Date.now() - cache.ts < CACHE_MS; }

async function getCategories(env) {
  if (cache.cat && freshCache()) return cache.cat;
  const titleProp = await getTitleProp(env, env.DB_CATEGORY);
  const pages = await queryAll(env, env.DB_CATEGORY);
  const byId = {}, byName = {};
  for (const p of pages) {
    const name = p.properties[titleProp]?.title?.[0]?.plain_text || "";
    const kind = p.properties[P.kind]?.select?.name || "";
    const entry = { id: p.id, name, kind, budget: p.properties["予算"]?.number || 0 };
    byId[p.id] = entry;
    if (name) byName[name] = entry;
  }
  cache.cat = { byId, byName };
  cache.ts = Date.now();
  return cache.cat;
}

// 口座DBの「支払日」数値列の名前を検出（表記ゆれ：支払日／支払い日 を許容）
function detectAccountDayProp(props) {
  for (const [name, prop] of Object.entries(props)) {
    if (prop.type === "number" && ["支払日", "支払い日"].includes(normName(name))) return name;
  }
  for (const [name, prop] of Object.entries(props)) {
    if (prop.type === "number" && normName(name).includes("支払")) return name;
  }
  return null;
}
async function findAccountDayProp(env) {
  const adb = await notion(env, `databases/${env.DB_ACCOUNT}`);
  return detectAccountDayProp(adb.properties);
}

async function getAccounts(env) {
  if (cache.acc && freshCache()) return cache.acc;
  const titleProp = await getTitleProp(env, env.DB_ACCOUNT);

  // 口座DBの「タイプ」リレーション列名・「支払日」数値列を検出
  const adb = await notion(env, `databases/${env.DB_ACCOUNT}`);
  let typeProp = null;
  for (const [name, prop] of Object.entries(adb.properties)) {
    if (prop.type === "relation" && normName(name) === "タイプ") { typeProp = name; break; }
  }
  const dayProp = detectAccountDayProp(adb.properties);

  const pages = await queryAll(env, env.DB_ACCOUNT);

  // 口座が参照しているタイプページIDを集めて、名前を引く
  const typeNames = {};
  if (typeProp) {
    const typeIds = new Set();
    for (const p of pages) {
      const id = p.properties[typeProp]?.relation?.[0]?.id;
      if (id) typeIds.add(id);
    }
    for (const id of typeIds) {
      try {
        const tp = await notion(env, `pages/${id}`);
        let nm = "";
        for (const v of Object.values(tp.properties)) {
          if (v.type === "title") { nm = v.title?.[0]?.plain_text || ""; break; }
        }
        typeNames[id] = nm || "その他";
      } catch (e) { typeNames[id] = "その他"; }
    }
  }

  const byId = {}, byName = {};
  for (const p of pages) {
    const name = p.properties[titleProp]?.title?.[0]?.plain_text || "";
    const typeId = typeProp ? p.properties[typeProp]?.relation?.[0]?.id : null;
    const type = typeId ? (typeNames[typeId] || "その他") : "その他";
    const day = dayProp ? (p.properties[dayProp]?.number || 0) : 0;
    const entry = { id: p.id, name, type, day };
    byId[p.id] = entry;
    if (name) byName[name] = entry;
  }
  cache.acc = { byId, byName };
  return cache.acc;
}

function classify(kind) {
  const k = (kind || "").replace(/\s/g, "");
  if (k.includes("固定費")) return "fixed";
  if (k.includes("収入"))   return "income";
  if (k.includes("支出"))   return "variable";
  return "ignore";
}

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
// 会計月(YYYY-MM)の範囲（日本時間）。開始日0:00 〜 次の切り替え日0:00の手前
function fiscalRange(monthStr) {
  return { start: `${fiscalStartDate(monthStr)}T00:00:00.000+09:00`, end: `${fiscalEndDate(monthStr)}T00:00:00.000+09:00` };
}

// 月ページを探す。無ければ自動で作る（26日の切り替え後、最初の登録のときに作られる）。
// 予算は、いちばん新しい月ページの値を引き継ぐ（無ければ DEFAULT_BUDGET）。
async function ensureMonthPage(env, monthStr) {
  const titleProp = await getTitleProp(env, env.DB_MONTH);
  const found = await queryAll(env, env.DB_MONTH, {
    property: titleProp,
    title: { equals: monthStr },
  });
  if (found.length > 0) return found[0].id;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(monthStr)) throw new Error(`月の形式が正しくありません: ${monthStr}`);
  // 直近の月ページから予算を引き継ぐ
  let budget = Number(env.DEFAULT_BUDGET || 100000);
  try {
    const r = await notion(env, `databases/${env.DB_MONTH}/query`, "POST", {
      page_size: 1, sorts: [{ property: titleProp, direction: "descending" }],
    });
    const prev = r.results?.[0]?.properties?.[P.budget]?.number;
    if (typeof prev === "number") budget = prev;
  } catch (e) { /* 取れなければ既定の予算 */ }
  const props = {};
  props[titleProp] = { title: [{ text: { content: monthStr } }] };
  props[P.budget] = { number: budget };
  // 同時に2件が走っても二重に作らないよう、作成後にもう一度探す
  const created = await notion(env, "pages", "POST", { parent: { database_id: env.DB_MONTH }, properties: props });
  const again = await queryAll(env, env.DB_MONTH, { property: titleProp, title: { equals: monthStr } });
  if (again.length > 1) {
    const keep = again.slice().sort((x, y) => String(x.created_time).localeCompare(String(y.created_time)))[0];
    if (keep.id !== created.id) {
      try { await notion(env, `pages/${created.id}`, "PATCH", { archived: true }); } catch (e) {}
      return keep.id;
    }
  }
  return created.id;
}

// 金額が「指定あり（0を含む）」かを判定。NMD（ノーマネーデー）は0円で登録できるようにする
function amountProvided(v) {
  return !(v == null || v === "");
}

async function addTransaction(env, input) {
  if (input.category) input = { ...input, ...normCat(input.category, input.subcategory) };
  if (!input.date || !amountProvided(input.amount) || !input.category) {
    throw new Error("date / amount / category は必須です");
  }
  const cats = await getCategories(env);
  const cat = cats.byName[input.category];
  if (!cat) throw new Error(`カテゴリが見つかりません: ${input.category}`);

  const monthStr = fiscalMonthOf(input.date);
  const monthId = await ensureMonthPage(env, monthStr);
  const txTitleProp = await getTitleProp(env, env.DB_TX);
  const dateProp = await findDateProp(env, env.DB_TX);
  const accs = await getAccounts(env);

  const props = {};
  props[txTitleProp] = { title: [{ text: { content: input.memo || cat.name } }] };
  props[dateProp]    = { date: { start: input.date } };
  props[P.amount]    = { number: Number(input.amount) };
  props[P.category]  = { relation: [{ id: cat.id }] };
  props[P.month]     = { relation: [{ id: monthId }] };

  if (input.subcategory && (SUBCATS[cat.name] || []).includes(input.subcategory)) {
    props[P.subcat] = { select: { name: input.subcategory } };
  }
  const outName = input.accountOut || (cat.kind !== "収入" ? input.account : null);
  const inName  = input.accountIn  || (cat.kind === "収入" ? input.account : null);
  if (outName && accs.byName[outName]) props[P.accOut] = { relation: [{ id: accs.byName[outName].id }] };
  if (inName  && accs.byName[inName])  props[P.accIn]  = { relation: [{ id: accs.byName[inName].id }] };

  const created = await notion(env, "pages", "POST", {
    parent: { database_id: env.DB_TX }, properties: props,
  });
  return { ok: true, id: created.id, month: monthStr, kind: cat.kind };
}

async function getSummary(env, monthStr) {
  const [cats, accs, dateProp, txTitleProp, monthTitle] = await Promise.all([
    getCategories(env), getAccounts(env), findDateProp(env, env.DB_TX), getTitleProp(env, env.DB_TX), getTitleProp(env, env.DB_MONTH),
  ]);
  const { start, end } = fiscalRange(monthStr);

  // 取引の一覧と、月ページ（予算）は同時に取る
  const [txs, monthPages] = await Promise.all([
    queryAll(env, env.DB_TX, {
      and: [
        { property: dateProp, date: { on_or_after: start } },
        { property: dateProp, date: { before: end } },
      ],
    }),
    queryAll(env, env.DB_MONTH, { property: monthTitle, title: { equals: monthStr } }),
  ]);

  let income = 0, variableExpense = 0, fixedExpense = 0;
  const byCategory = {};
  const byAccount = {};
  const list = [];

  for (const t of txs) {
    const amount = t.properties[P.amount]?.number || 0;
    const date = t.properties[dateProp]?.date?.start || "";
    const catId = t.properties[P.category]?.relation?.[0]?.id;
    const cat = catId ? cats.byId[catId] : null;
    const bucket = classify(cat?.kind);

    if (bucket === "income") income += amount;
    else if (bucket === "fixed") fixedExpense += amount;
    else if (bucket === "variable") variableExpense += amount;

    if (cat && (bucket === "variable" || bucket === "fixed")) {
      if (!byCategory[cat.name]) byCategory[cat.name] = { amount: 0, kind: cat.kind };
      byCategory[cat.name].amount += amount;
    }

    const outId = t.properties[P.accOut]?.relation?.[0]?.id;
    const inId  = t.properties[P.accIn]?.relation?.[0]?.id;
    if (outId && accs.byId[outId]) {
      const n = accs.byId[outId].name;
      byAccount[n] = byAccount[n] || { out: 0, in: 0 };
      byAccount[n].out += amount;
    }
    if (inId && accs.byId[inId]) {
      const n = accs.byId[inId].name;
      byAccount[n] = byAccount[n] || { out: 0, in: 0 };
      byAccount[n].in += amount;
    }

    const memo = t.properties[txTitleProp]?.title?.[0]?.plain_text || "";
    const accName = (outId && accs.byId[outId]?.name) || (inId && accs.byId[inId]?.name) || "";
    const sub = t.properties[P.subcat]?.select?.name || "";
    list.push({
      id: t.id, date, amount,
      category: cat?.name || "", subcategory: sub, kind: cat?.kind || "",
      account: accName, memo,
    });
  }

  const budget = monthPages[0]?.properties?.[P.budget]?.number
                 ?? Number(env.DEFAULT_BUDGET || 100000);

  return {
    ok: true,
    _version: "FISCAL-26",
    month: monthStr,
    income, variableExpense, fixedExpense,
    balance: income - variableExpense - fixedExpense,
    budget,
    budgetUsedPct: budget > 0 ? (variableExpense / budget) * 100 : 0,
    budgetRemaining: budget - variableExpense,
    byCategory, byAccount,
    transactions: list.sort((a, b) => b.date.localeCompare(a.date)),
  };
}

async function deleteTransaction(env, id) {
  if (!id) throw new Error("id が必要です");
  await notion(env, `pages/${id}`, "PATCH", { archived: true });
  return { ok: true, id };
}

async function updateTransaction(env, input) {
  if (!input.id) throw new Error("id が必要です");
  if (input.category) input = { ...input, ...normCat(input.category, input.subcategory) };
  const cats = await getCategories(env);
  const cat = cats.byName[input.category];
  if (!cat) throw new Error(`カテゴリが見つかりません: ${input.category}`);

  const monthStr = fiscalMonthOf(input.date);
  const monthId = await ensureMonthPage(env, monthStr);
  const dateProp = await findDateProp(env, env.DB_TX);
  const txTitleProp = await getTitleProp(env, env.DB_TX);

  const props = {};
  props[txTitleProp] = { title: [{ text: { content: input.memo || cat.name } }] };
  props[dateProp]    = { date: { start: input.date } };
  props[P.amount]    = { number: Number(input.amount) };
  props[P.category]  = { relation: [{ id: cat.id }] };
  props[P.month]     = { relation: [{ id: monthId }] };
  props[P.accOut]    = { relation: [] };
  props[P.accIn]     = { relation: [] };
  props[P.subcat]    = { select: null };

  if (input.account) {
    const accs = await getAccounts(env);
    const acc = accs.byName[input.account];
    if (acc) {
      const slot = cat.kind === "収入" ? P.accIn : P.accOut;
      props[slot] = { relation: [{ id: acc.id }] };
    }
  }
  if (input.subcategory && (SUBCATS[cat.name] || []).includes(input.subcategory)) {
    props[P.subcat] = { select: { name: input.subcategory } };
  }
  await notion(env, `pages/${input.id}`, "PATCH", { properties: props });
  return { ok: true, id: input.id, month: monthStr };
}

// 明細の検索（全期間・新しい順）。空白で区切ると「すべての語を含む」になる。
// 1語は、メモ・カテゴリ・サブカテゴリ・口座のどれかに含まれていれば当たり（例：「電気」→ サブカテゴリ「電気代」やメモの「〇〇電気」）
const SEARCH_LIMIT = 3000;   // Workerからの呼び出し回数の上限に当たらないための天井（100件ごとに1回）
async function searchTransactions(env, q) {
  const words = String(q || "").trim().split(/[\s　]+/).filter(Boolean).slice(0, 5);
  if (!words.length) return { ok: true, transactions: [], more: false };
  const [cats, accs, dateProp, txTitleProp, db] = await Promise.all([
    getCategories(env), getAccounts(env), findDateProp(env, env.DB_TX), getTitleProp(env, env.DB_TX), notion(env, `databases/${env.DB_TX}`),
  ]);
  // Notionは、選択肢に無い値で絞り込むとエラーになることがあるので、実際にある選択肢だけを使う
  const subOptions = (db.properties[P.subcat]?.select?.options || []).map((o) => o.name);
  const norm = (s) => String(s || "").normalize("NFKC").toLowerCase();
  const groups = words.map((w) => {
    const hit = (name) => norm(name).includes(norm(w));
    const or = [...new Set([w, w.normalize("NFKC")])].map((v) => ({ property: txTitleProp, title: { contains: v } }));
    for (const s of subOptions) if (hit(s)) or.push({ property: P.subcat, select: { equals: s } });
    for (const c of Object.values(cats.byId)) if (hit(c.name)) or.push({ property: P.category, relation: { contains: c.id } });
    for (const [id, a] of Object.entries(accs.byId)) {
      if (!hit(a.name)) continue;
      or.push({ property: P.accOut, relation: { contains: id } }, { property: P.accIn, relation: { contains: id } });
    }
    return { or: or.slice(0, 100) };
  });

  const txs = [];
  let cursor;
  do {
    const body = { page_size: 100, filter: { and: groups }, sorts: [{ property: dateProp, direction: "descending" }] };
    if (cursor) body.start_cursor = cursor;
    const data = await notion(env, `databases/${env.DB_TX}/query`, "POST", body);
    txs.push(...data.results);
    cursor = data.has_more ? data.next_cursor : undefined;
  } while (cursor && txs.length < SEARCH_LIMIT);

  const transactions = txs.map((t) => {
    const pr = t.properties;
    const cat = cats.byId[pr[P.category]?.relation?.[0]?.id];
    const acc = accs.byId[pr[P.accOut]?.relation?.[0]?.id] || accs.byId[pr[P.accIn]?.relation?.[0]?.id];
    return {
      id: t.id, date: pr[dateProp]?.date?.start || "", amount: pr[P.amount]?.number || 0,
      category: cat?.name || "", subcategory: pr[P.subcat]?.select?.name || "", kind: cat?.kind || "",
      account: acc?.name || "", memo: (pr[txTitleProp]?.title || []).map((x) => x.plain_text).join(""),
    };
  });
  return { ok: true, transactions, more: !!cursor };
}

// カテゴリとサブカテゴリだけを付け直す（日付・金額・口座・メモ・月は触らない）。古い月のページが無くても使える
async function recategorizeTransaction(env, input) {
  if (!input.id) throw new Error("id が必要です");
  const n = normCat(input.category, input.subcategory);
  const cats = await getCategories(env);
  const cat = cats.byName[n.category];
  if (!cat) throw new Error(`カテゴリが見つかりません: ${n.category}`);
  const props = { [P.category]: { relation: [{ id: cat.id }] }, [P.subcat]: { select: null } };
  if (n.subcategory && (SUBCATS[cat.name] || []).includes(n.subcategory)) props[P.subcat] = { select: { name: n.subcategory } };
  await notion(env, `pages/${input.id}`, "PATCH", { properties: props });
  return { ok: true, id: input.id, category: cat.name, subcategory: n.subcategory };
}

// 月ごとの推移（分析画面用）。期間内の取引を1回だけ取り、会計月・カテゴリ・サブカテゴリごとに合計して返す
async function getTrend(env, from, to) {
  if (!/^\d{4}-\d{2}$/.test(from || "") || !/^\d{4}-\d{2}$/.test(to || "") || from > to) throw new Error("from / to は YYYY-MM で指定してください");
  const [cats, dateProp, txTitleProp] = await Promise.all([getCategories(env), findDateProp(env, env.DB_TX), getTitleProp(env, env.DB_TX)]);
  const start = fiscalRange(from).start, end = fiscalRange(to).end;
  const txs = await queryAll(env, env.DB_TX, { and: [
    { property: dateProp, date: { on_or_after: start } },
    { property: dateProp, date: { before: end } },
  ] });
  const months = {};
  for (const t of txs) {
    const date = t.properties[dateProp]?.date?.start || "";
    if (!date) continue;
    const m = fiscalMonthOf(date);
    if (m < from || m > to) continue;
    const catId = t.properties[P.category]?.relation?.[0]?.id;
    const cat = catId ? cats.byId[catId] : null;
    if (!cat) continue;
    const amount = t.properties[P.amount]?.number || 0;
    const sub = t.properties[P.subcat]?.select?.name || "";
    const mo = (months[m] ||= { cats: {}, n: 0, bonus: { income: 0, expense: 0 } });
    mo.n++;
    // 賞与（メモが「給与明細 YYYY-MM賞与 …」）の分は別に集計して、通常月と比べられるようにする
    const memo = t.properties[txTitleProp]?.title?.[0]?.plain_text || "";
    if (/^給与明細\s*\S*賞与/.test(memo)) {
      if (/収入/.test(cat.kind || "")) mo.bonus.income += amount;
      else if (/支出|固定費/.test(cat.kind || "") && cat.name !== "投資" && cat.name !== "貯金") mo.bonus.expense += amount;
    }
    const c = (mo.cats[cat.name] ||= { kind: cat.kind, amount: 0, subs: {} });
    c.amount += amount;
    c.subs[sub] = (c.subs[sub] || 0) + amount;
  }
  return { ok: true, from, to, months };
}

// カテゴリごとの予算（Notion「家計簿-カテゴリー」の「予算」。毎月共通）
async function setCategoryBudget(env, input) {
  const cats = await getCategories(env);
  const cat = cats.byName[normCat(input.name, "").category] || cats.byName[input.name];
  if (!cat) throw new Error(`カテゴリが見つかりません: ${input.name}`);
  const v = Math.max(0, Math.round(Number(input.budget) || 0));
  await notion(env, `pages/${cat.id}`, "PATCH", { properties: { "予算": { number: v } } });
  cache.cat = null;
  return { ok: true, name: cat.name, budget: v };
}

// ---- 目的別貯金（「貯める」画面。Notion の「家計簿-目的別貯金」DB。Muse など他のAIからも Notion で読み書きできる） ----
const DB_POTS_DEFAULT = "43b61552809a8102820ff76218106ca1";
const POT_ICONS = ["pig", "plane", "home", "gift", "car", "laptop", "cap", "shield"];
function potsDb(env) { return env.DB_POTS || DB_POTS_DEFAULT; }
function potRow(p) {
  const pr = p.properties || {};
  return {
    id: p.id,
    name: pr["名前"]?.title?.[0]?.plain_text || "",
    type: pr["種別"]?.select?.name || "目的",
    target: pr["目標額"]?.number || 0,
    saved: pr["貯めた額"]?.number || 0,
    icon: pr["アイコン"]?.select?.name || "pig",
    order: pr["並び順"]?.number ?? 0,
  };
}
async function getPots(env) {
  const pages = await queryAll(env, potsDb(env));
  const rows = pages.filter((p) => !p.archived && !p.in_trash).map(potRow);
  rows.sort((a, b) => (a.order - b.order) || a.name.localeCompare(b.name, "ja"));
  return { ok: true, pots: rows.filter((r) => r.type !== "月目標"), monthlyGoal: (rows.find((r) => r.type === "月目標") || {}).target || 0, monthlyGoalId: (rows.find((r) => r.type === "月目標") || {}).id || null };
}
async function savePot(env, input) {
  const props = {};
  const type = input.type === "月目標" ? "月目標" : "目的";
  props["種別"] = { select: { name: type } };
  if (input.name != null || !input.id) props["名前"] = { title: [{ text: { content: String(input.name || (type === "月目標" ? "月の貯金目標" : "（名前なし）")).slice(0, 100) } }] };
  if (input.target != null) props["目標額"] = { number: Math.max(0, Math.round(Number(input.target) || 0)) };
  if (input.saved != null) props["貯めた額"] = { number: Math.max(0, Math.round(Number(input.saved) || 0)) };
  if (input.icon != null) props["アイコン"] = { select: { name: POT_ICONS.includes(input.icon) ? input.icon : "pig" } };
  if (input.order != null) props["並び順"] = { number: Number(input.order) || 0 };
  if (input.id) { const r = await notion(env, `pages/${input.id}`, "PATCH", { properties: props }); return { ok: true, pot: potRow(r) }; }
  const r = await notion(env, "pages", "POST", { parent: { database_id: potsDb(env) }, properties: props });
  return { ok: true, pot: potRow(r) };
}
async function deletePot(env, id) {
  if (!id) throw new Error("id が必要です");
  await notion(env, `pages/${id}`, "PATCH", { archived: true });   // ごみ箱へ（Notion で復元できる）
  return { ok: true, id };
}

async function getOptions(env) {
  const cats = await getCategories(env);
  const accs = await getAccounts(env);
  return {
    ok: true,
    categories: Object.values(cats.byName).filter((c) => !HIDDEN_CATS.has(c.name)).map((c) => ({ name: c.name, kind: c.kind, budget: c.budget || 0 })),
    accounts: Object.values(accs.byName).map((a) => ({ name: a.name, type: a.type, day: a.day || 0 })),
    subcats: SUBCATS,
  };
}

async function getBalances(env) {
  const accs = await getAccounts(env);
  const adb = await notion(env, `databases/${env.DB_ACCOUNT}`);
  let balProp = null;
  for (const [name, prop] of Object.entries(adb.properties)) {
    if (prop.type === "formula" && normName(name).includes("現在の収支")) { balProp = name; break; }
  }
  const titleProp = await getTitleProp(env, env.DB_ACCOUNT);
  const pages = await queryAll(env, env.DB_ACCOUNT);
  const balances = {};
  for (const p of pages) {
    const name = p.properties[titleProp]?.title?.[0]?.plain_text || "";
    if (!name) continue;
    const f = balProp ? p.properties[balProp]?.formula : null;
    const val = f ? (f.number ?? 0) : 0;
    const type = accs.byName[name]?.type || "その他";
    balances[name] = { type, balance: val };
  }
  return { ok: true, balances };
}

async function getBillsSchema(env) {
  if (!env.DB_BILLS) {
    throw new Error("DB_BILLS が未設定です（Cloudflareの環境変数に固定費・サブスクDBのIDを追加してください）");
  }
  const db = await notion(env, `databases/${env.DB_BILLS}`);
  const entries = Object.entries(db.properties);
  const used = new Set();
  const find = (type, ...names) => {
    const targets = names.map(normName);
    for (const [name, prop] of entries) {
      if (prop.type === type && !used.has(name) && targets.includes(normName(name))) { used.add(name); return name; }
    }
    for (const [name, prop] of entries) {
      if (prop.type === type && !used.has(name)) { used.add(name); return name; }
    }
    return null;
  };
  return {
    title:   find("title", "名前"),
    amount:  find("number", "金額"),
    day:     find("number", "支払日"),
    type:    find("select", "種別"),
    account: find("relation", "口座"),
    memo:    find("rich_text", "メモ"),
    enabled: find("checkbox", "有効"),
  };
}

function billPropsFromInput(sc, accs, input) {
  const props = {};
  if (sc.title)   props[sc.title]   = { title: [{ text: { content: input.name || "" } }] };
  if (sc.amount)  props[sc.amount]  = { number: (input.amount != null && input.amount !== "" && Number(input.amount) > 0) ? Number(input.amount) : null };
  if (sc.day)     props[sc.day]     = { number: (input.day != null && input.day !== "" && Number(input.day) > 0) ? Number(input.day) : null };
  if (sc.type)    props[sc.type]    = input.type ? { select: { name: input.type } } : { select: null };
  if (sc.memo)    props[sc.memo]    = { rich_text: input.memo ? [{ text: { content: input.memo } }] : [] };
  if (sc.enabled) props[sc.enabled] = { checkbox: input.enabled !== false };
  if (sc.account) {
    const acc = input.account ? accs.byName[input.account] : null;
    props[sc.account] = acc ? { relation: [{ id: acc.id }] } : { relation: [] };
  }
  return props;
}

async function getBills(env) {
  const sc = await getBillsSchema(env);
  const accs = await getAccounts(env);
  const pages = await queryAll(env, env.DB_BILLS);
  const bills = pages.map((p) => {
    const props = p.properties;
    const name    = sc.title   ? (props[sc.title]?.title?.[0]?.plain_text || "") : "";
    const amount  = sc.amount  ? (props[sc.amount]?.number || 0) : 0;
    const day     = sc.day     ? (props[sc.day]?.number || 0) : 0;
    const type    = sc.type    ? (props[sc.type]?.select?.name || "") : "";
    const accId   = sc.account ? (props[sc.account]?.relation?.[0]?.id || null) : null;
    const account = accId && accs.byId[accId] ? accs.byId[accId].name : "";
    const memo    = sc.memo    ? (props[sc.memo]?.rich_text?.[0]?.plain_text || "") : "";
    const enabled = sc.enabled ? (props[sc.enabled]?.checkbox ?? true) : true;
    return { id: p.id, name, amount, day, type, account, memo, enabled };
  });
  bills.sort((a, b) => (a.day || 99) - (b.day || 99));
  return { ok: true, bills };
}

async function addBill(env, input) {
  if (!input.name) throw new Error("名前は必須です");
  const sc = await getBillsSchema(env);
  const accs = await getAccounts(env);
  const props = billPropsFromInput(sc, accs, input);
  const created = await notion(env, "pages", "POST", {
    parent: { database_id: env.DB_BILLS }, properties: props,
  });
  return { ok: true, id: created.id };
}

async function updateBill(env, input) {
  if (!input.id) throw new Error("id が必要です");
  const sc = await getBillsSchema(env);
  const accs = await getAccounts(env);
  const props = billPropsFromInput(sc, accs, input);
  await notion(env, `pages/${input.id}`, "PATCH", { properties: props });
  return { ok: true, id: input.id };
}

async function deleteBill(env, id) {
  if (!id) throw new Error("id が必要です");
  await notion(env, `pages/${id}`, "PATCH", { archived: true });
  return { ok: true, id };
}

// ============================================================
//  取込記録（Import Log）DB
// ============================================================
async function getIlogSchema(env) {
  if (!env.DB_IMPORTLOG) {
    throw new Error("DB_IMPORTLOG が未設定です（CloudflareにNotionの取込記録DBのIDを追加してください）");
  }
  const db = await notion(env, `databases/${env.DB_IMPORTLOG}`);
  const entries = Object.entries(db.properties);
  const used = new Set();
  const find = (type, ...names) => {
    const targets = names.map(normName);
    for (const [name, prop] of entries) {
      if (prop.type === type && !used.has(name) && targets.includes(normName(name))) { used.add(name); return name; }
    }
    for (const [name, prop] of entries) {
      if (prop.type === type && !used.has(name)) { used.add(name); return name; }
    }
    return null;
  };
  return {
    title:   find("title", "取込元", "口座", "名前"),
    memo:    find("rich_text", "メモ"),
    detail:  find("rich_text", "明細"),
    count:   find("number", "件数"),
    period:  find("date", "対象期間", "期間", "日付"),
    savedAt: find("date", "取込日時", "保存日時"),
  };
}

// 明細（取引スナップショット）の Notion テキスト ⇔ 配列 変換
function ilogDetailText(snapshot) {
  return (snapshot || []).map(t =>
    `${t.date || ""} ｜ ${t.name || ""} ｜ ${t.category || ""} ｜ ¥${Math.round(Number(t.amount) || 0)}`
  ).join("\n");
}
function parseIlogDetail(text) {
  return String(text || "").split("\n").map(line => {
    if (!line.trim()) return null;
    const p = line.split("｜").map(s => s.trim());
    const amount = p[3] ? (Number(String(p[3]).replace(/[¥,\s]/g, "")) || 0) : 0;
    return { date: p[0] || "", name: p[1] || "", category: p[2] || "", amount };
  }).filter(Boolean);
}
// rich_text は1テキスト2000字制限。長い明細は分割する
function rtChunks(txt) {
  const out = []; let s = String(txt || "");
  while (s.length > 0) { out.push({ text: { content: s.slice(0, 1900) } }); s = s.slice(1900); }
  return out;
}

function ilogPropsFromInput(sc, input) {
  const props = {};
  if (sc.title)  props[sc.title]  = { title: [{ text: { content: input.source || "（口座未選択）" } }] };
  if (sc.memo)   props[sc.memo]   = { rich_text: input.memo ? rtChunks(input.memo) : [] };
  if (sc.detail) {
    const snap = Array.isArray(input.txSnapshot) ? input.txSnapshot : [];
    props[sc.detail] = { rich_text: rtChunks(ilogDetailText(snap)) };
  }
  if (sc.count) {
    const n = Array.isArray(input.txSnapshot) ? input.txSnapshot.length
            : (input.count != null ? Number(input.count) : 0);
    props[sc.count] = { number: n || 0 };
  }
  if (sc.period) {
    if (input.from) {
      const range = { start: input.from };
      if (input.to && input.to !== input.from) range.end = input.to;
      props[sc.period] = { date: range };
    } else {
      props[sc.period] = { date: null };
    }
  }
  if (sc.savedAt && input.savedAt) {
    props[sc.savedAt] = { date: { start: input.savedAt } };
  }
  return props;
}

async function getIlog(env) {
  const sc = await getIlogSchema(env);
  const pages = await queryAll(env, env.DB_IMPORTLOG);
  const entries = pages.map(p => {
    const props = p.properties;
    const source = sc.title ? (props[sc.title]?.title?.[0]?.plain_text || "") : "";
    const pd = sc.period ? props[sc.period]?.date : null;
    const from = pd?.start || "";
    const to = pd?.end || pd?.start || "";
    const memo = sc.memo ? (props[sc.memo]?.rich_text?.map(t => t.plain_text).join("") || "") : "";
    const detailTxt = sc.detail ? (props[sc.detail]?.rich_text?.map(t => t.plain_text).join("") || "") : "";
    const txSnapshot = parseIlogDetail(detailTxt);
    let savedAt = sc.savedAt ? (props[sc.savedAt]?.date?.start || "") : "";
    if (!savedAt) savedAt = p.created_time || "";
    return { id: p.id, source, from, to, memo, savedAt, txSnapshot };
  });
  // 古い順（フロント側で reverse して新しい順に表示）
  entries.sort((a, b) => (a.savedAt || "").localeCompare(b.savedAt || ""));
  return { ok: true, entries };
}

async function addIlog(env, input) {
  const sc = await getIlogSchema(env);
  const props = ilogPropsFromInput(sc, input);
  const created = await notion(env, "pages", "POST", {
    parent: { database_id: env.DB_IMPORTLOG }, properties: props,
  });
  return { ok: true, id: created.id };
}

async function updateIlog(env, input) {
  if (!input.id) throw new Error("id が必要です");
  const sc = await getIlogSchema(env);
  const props = ilogPropsFromInput(sc, input);
  await notion(env, `pages/${input.id}`, "PATCH", { properties: props });
  return { ok: true, id: input.id };
}

async function deleteIlog(env, id) {
  if (!id) throw new Error("id が必要です");
  await notion(env, `pages/${id}`, "PATCH", { archived: true });
  return { ok: true, id };
}

async function updateAccountDay(env, input) {
  const accs = await getAccounts(env);
  let id = input.id;
  if (!id && input.name) id = accs.byName[input.name]?.id;
  if (!id) throw new Error(`口座が見つかりません: ${input.name || input.id || ""}`);
  const dayProp = await findAccountDayProp(env);
  if (!dayProp) throw new Error("口座DBに『支払日』の数値プロパティが見つかりません");
  const day = (input.day != null && input.day !== "" && Number(input.day) > 0) ? Number(input.day) : null;
  const props = {};
  props[dayProp] = { number: day };
  await notion(env, `pages/${id}`, "PATCH", { properties: props });
  cache.acc = null; cache.ts = 0;
  return { ok: true, id, day: day || 0 };
}

// ============================================================
//  スクショ/PDF を Gemini で解析して取引を抽出
// ============================================================

async function parseStatement(env, input) {
  if (!env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY が未設定です");
  const files = input.files || [];
  if (!files.length) throw new Error("ファイルがありません");

  const cats = await getCategories(env);
  const catList = Object.values(cats.byName).map(c => c.name).join("、");
  const subList = Object.entries(SUBCATS).map(([p, s]) => `【${p}】${s.join(" / ")}`).join("\n");
  const today = input.today || new Date().toISOString().slice(0, 10);

  // フロントから追加ルールが来た場合は末尾に付与
  const extraHint = input.hint ? `\n\n${input.hint}` : "";

  const parts = [];
  for (const f of files) {
    parts.push({ inline_data: { mime_type: f.media_type || "image/jpeg", data: f.data } });
  }
  parts.push({ text:
`銀行明細・カード/決済アプリの履歴、交通系IC（Suica/PASMO等）の利用履歴、または店舗レシート/EC履歴の画像・PDFです。取引を1件ずつ抽出してください。

親カテゴリ候補: ${catList}

サブカテゴリ候補（必ず下の表記そのままで出力。親に属するものだけ）:
${subList}

【交通系IC（Suica / PASMO 等）の利用履歴（SF・電子マネー利用履歴）の読み取り】
画面が「月日 / 種別(入・出・＊入・オート・バス・物販 等) / 利用場所(駅名) / 残高・差額」の表のときは、必ず次のとおり厳密に扱う。
A. 鉄道1回の乗車は「入」の行と直後の「出」の行で1組（＝1件）。金額は『出』の行の差額（増減欄のマイナスの数字）の絶対値＝運賃。name は「入の駅名→出の駅名」とする（例：横浜→蒲田、矢口渡→東急蒲田）。
B. 「残高」（¥付きで表示される大きい数字、例 ¥1,782）は絶対に金額にしない。使うのは差額（運賃）だけ。
C. 「オート」「オートチャージ」「チャージ」「入金」や、差額がプラス（例 +1,000）の行はカードへの入金であり支出ではない。取引として一切出力しない（完全に除外）。立て替えにもしない。
D. 「バス」など1行で完結する運賃は、その差額の絶対値を amount、利用場所を name にする。
E. 物販（駅名でなく店名が表示されるIC決済）は交通ではない。通常どおり店名・品目で分類する。
F. 駅名の表記ゆれ：通勤判定では「東急蒲田」「JR蒲田」「京急蒲田」はすべて「蒲田」とみなす。

【判定優先ルール】
0. 【最優先】平日（月〜金）の鉄道運賃で、矢口渡⇔蒲田、蒲田⇔川崎（往復・どちらの方面でも。蒲田は東急/JR/京急を含む）に該当する乗車は、すべてカテゴリ「立て替え」・サブカテゴリ「会社への立替」とする（通勤の会社立替のため）。それ以外の鉄道運賃は「交通/電車・バス」。このルールは下記の交通ルール(6)より優先する。※オートチャージ等の入金は上記Cのとおり完全に除外する。
1. QOO10の購入/決済は原則「美容/スキンケア」。ZOZOTOWNは原則「衣服/服」。
2. 商品名が分かる(レシート/EC)なら品名で厳密に。店名と金額だけ(銀行/電子Pay)なら店名で推測する。
3. スーパー(ライフ/サミット/イオン等)・ディスカウントは「食費/スーパー」。コンビニ(セブン/ファミマ/ローソン)は原則「食費/コンビニ」。ただし詳細レシートで日用品のみなら「日用雑貨/消耗品」。
4. カフェ(スタバ/ドトール等)や飲食店で単独額(目安3,000円以下)は「食費/外食」か「食費/カフェ」。明らかに居酒屋や高額で複数人分(目安5,000円超)のみ「交際・エンタメ/食事・飲み会」。
5. ドラッグストア(マツキヨ/ウエルシア/スギ薬局等)は原則「日用雑貨/消耗品」。詳細に化粧水・美容液・ファンデ等の美容用途があればその行のみ「美容/スキンケア」か「美容/コスメ」に分割。調剤薬局や処方箋は「医療・保険/医療の薬」。
6. モバイルSuica/PASMOチャージや鉄道会社名義は「交通/電車・バス」。GO/タクシーは「交通/タクシー」。
7. Apple/Amazon Prime/Netflix等の定期決済は「サブスク/動画・音楽」か「サブスク/ツール・アプリ」。電気・ガス・水道・通信・家賃の引き落としは「固定費」の各サブ。
8. 店名も品名も特定不能(例: AMAZON.CO.JP 等)は一旦「日用雑貨/生活雑貨」とする。
9. 楽天カードの明細で利用先が「楽天SP」「楽天ＳＰ」「RakutenSP」等の場合は、楽天ペイ経由の支払い。name は「楽天ペイ」とする（他に具体的な店舗名が読み取れればその後ろに併記。例：楽天ペイ ○○）。カテゴリは店名・品名から判断できなければ空のままにする（後でユーザーが選ぶ）。

【仕訳・分類ルール】
1. 店名や品名から用途が推測できる場合は、漏れなくその情報を考慮して分類してください。
2. 「〇〇への送金」「〇〇さんへ」「送金」といった送金系のデータは、一律「交際・エンタメ」カテゴリ・サブカテゴリ「食事・飲み会」として処理してください。${extraHint}

ルール:
- amount は正の整数(円)。¥・カンマ・マイナスは外す。
- 交通系ICの乗車は『残高』ではなく『差額（運賃）』を amount にする。オートチャージ・入金（差額プラス）の行は出力しない（上の交通系ICルール参照）。
- date は YYYY-MM-DD。年が無ければ今日(${today})基準で自然な年。未来日付にしない。
- name は店名・主な品目。
- レシートは原則「1枚＝合計1件」。小計・税・お預かり・お釣り・ポイントは取引にしない。明細は1行＝1取引、残高・合計・繰越は除外。
- category は親、subcategory は上の表記そのまま。迷えば空文字 ""。` });

  const model = env.PARSE_MODEL || "gemini-2.5-flash";
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: "POST",
      headers: { "x-goog-api-key": env.GEMINI_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                date:        { type: "STRING" },
                amount:      { type: "NUMBER" },
                name:        { type: "STRING" },
                category:    { type: "STRING" },
                subcategory: { type: "STRING" },
              },
              required: ["date", "amount", "name"],
            },
          },
        },
      }),
    }
  );

  const data = await res.json();
  if (!res.ok) throw new Error(`Gemini(${res.status}): ${data.error?.message || "error"}`);

  const text = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("").trim();
  if (!text) throw new Error("解析結果が空でした（画像が読めなかった可能性）");

  let rows;
  try { rows = JSON.parse(text); } catch (e) { throw new Error("解析結果をJSONとして読めませんでした"); }
  if (!Array.isArray(rows)) rows = [];

  rows = rows.map(r => {
    const date = String(r.date || "").slice(0, 10);
    const amount = Math.abs(Math.round(Number(r.amount) || 0));
    let { category: catName, subcategory: sub } = normCat(r.category || "", r.subcategory || "");
    if (sub && SUB_PARENT[sub]) catName = SUB_PARENT[sub];
    const c = cats.byName[catName];
    if (!c) { catName = ""; sub = ""; }
    else if (sub && !(SUBCATS[catName] || []).includes(sub)) sub = "";
    return { date, amount, name: r.name || "", category: catName, subcategory: sub, kind: c ? c.kind : "" };
  }).filter(r => r.amount > 0 && r.date);

  return { ok: true, transactions: rows };
}

// ============================================================
//  日記・つぶやき（旧 Worker「divine-voice-245a」をここに統合）
//  Notion のキーは Cloudflare の Secret に置く：NOTION_TWEET_KEY / NOTION_DIARY_KEY
//  対象の経路：/tweet /tweets /upload /diaries /diary /diary/:id
// ============================================================
const NOTION_TWEET_DB  = "37161552809a80b2a185c70c30b1ba96";
const NOTION_DIARY_DB  = "ff6f6ff756f745e6987ab6b5baf52335";
const VITA_DB = "44261552809a814586b0deb9c102ff13";   // 美容ログ

const DIARY_ROUTE = /^\/(tweet|tweets|upload|diaries|lifelog|lifelog\/weekly-note|prefs|diary(\/(update|relink|[a-f0-9\-]+))?|vita\/(state|photos|photo|photo\/delete|health))$/;

function cors(body, status = 200, extra = {}) {
  return new Response(body, {
    status,
    headers: { ...CORS, "Content-Type": "application/json", ...extra },
  });
}


// ── LIFELOG の 週・月・年 ページを探す（なければ作る）→ 日記に紐づける ──────────
const LL_WEEK_DB  = "15961552809a80b4b16fc332b5a09ad4";
const LL_MONTH_DB = "15961552809a8033af17ea5de0bc0db6";
const LL_YEAR_DB  = "2e661552809a8030a433d1019b8bed16";
function llWeekInfo(dateStr) {
  const d = new Date(dateStr.slice(0, 10) + "T00:00:00Z");
  const iso = (x) => x.toISOString().slice(0, 10);
  const y = d.getUTCFullYear(), m = d.getUTCMonth();
  const first = new Date(Date.UTC(y, m, 1)), last = new Date(Date.UTC(y, m + 1, 0));
  const dow = (d.getUTCDay() + 6) % 7;                       // 月=0
  const mon = new Date(d.getTime() - dow * 86400000), sun = new Date(mon.getTime() + 6 * 86400000);
  const fdow = (first.getUTCDay() + 6) % 7;
  const f1 = new Date(first.getTime() + (fdow === 0 ? 7 : 7 - fdow) * 86400000); // 1日より後の最初の月曜
  const n = mon >= f1 ? Math.round((mon - f1) / (7 * 86400000)) + 2 : 1;
  const ym = iso(first).slice(0, 7);
  return {
    year: String(y), month: "log-" + ym, monthStart: iso(first),
    week: `log-${ym} [term${n}]`,
    weekStart: iso(mon < first ? first : mon), weekEnd: iso(sun > last ? last : sun),
  };
}
async function llFindOrCreate(key, dbId, titleProp, name, dateProp, start, end, rel) {
  const q = await notionPost(`https://api.notion.com/v1/databases/${dbId}/query`, key,
    { filter: { property: titleProp, title: { equals: name } }, page_size: 1 });
  if (q.results && q.results[0]) return q.results[0].id;
  const props = { [titleProp]: { title: [{ text: { content: name } }] },
                  [dateProp]: { date: end && end !== start ? { start, end } : { start } } };
  Object.assign(props, rel || {});
  // 無ければ作る。本文には、テンプレートと同じ Review / Next の枠を入れておく
  const h3 = (t) => ({ object: "block", type: "heading_3", heading_3: { rich_text: [{ type: "text", text: { content: t } }], color: "blue" } });
  const box = () => ({ object: "block", type: "callout", callout: { icon: { type: "emoji", emoji: "💭" }, rich_text: [] } });
  const c = await notionPost("https://api.notion.com/v1/pages", key, { parent: { database_id: dbId }, properties: props,
    children: [h3("Review"), box(), h3("Next"), box()] });
  return c.id;
}
async function llEnsureRel(key, pageId, prop, targetId) {
  try {
    const h = { "Authorization": `Bearer ${key}`, "Notion-Version": "2022-06-28", "Content-Type": "application/json" };
    const r = await fetch(`https://api.notion.com/v1/pages/${pageId}`, { headers: h });
    const pg = await r.json();
    const cur = ((pg.properties && pg.properties[prop] && pg.properties[prop].relation) || []).map(x => x.id);
    const norm = (x) => String(x).replace(/-/g, "");
    if (cur.some(x => norm(x) === norm(targetId))) return;
    await fetch(`https://api.notion.com/v1/pages/${pageId}`, { method: "PATCH", headers: h,
      body: JSON.stringify({ properties: { [prop]: { relation: [...cur.map(id => ({ id })), { id: targetId }] } } }) });
  } catch (e) { /* リレーション補完に失敗しても日記の保存は止めない */ }
}
// 失敗しても日記の保存は止めない（空のオブジェクトを返す）
async function lifelogRelations(key, dateStr) {
  try {
    if (!/^\d{4}-\d{2}-\d{2}/.test(dateStr || "")) return {};
    const w = llWeekInfo(dateStr);
    const yearId = await llFindOrCreate(key, LL_YEAR_DB, "名前", w.year, "日付", w.year + "-01-01", null, null);
    const monthId = await llFindOrCreate(key, LL_MONTH_DB, "名前", w.month, "(A)日付", w.monthStart, null,
      { LIFELOG_Year: { relation: [{ id: yearId }] } });
    const weekId = await llFindOrCreate(key, LL_WEEK_DB, "名前", w.week, "日付", w.weekStart, w.weekEnd,
      { LIFELOG_Month: { relation: [{ id: monthId }] }, LIFELOG_Year: { relation: [{ id: yearId }] } });
    // 既に存在していた週・月ページにリレーションが抜けていたら足す（新規作成のときは作成時に付くので何も起きない）。
    // Notion側は双方向リレーションなので、片側を付ければ反対側にも映る。
    await llEnsureRel(key, monthId, "LIFELOG_Year", yearId);
    await llEnsureRel(key, weekId, "LIFELOG_Month", monthId);
    await llEnsureRel(key, weekId, "LIFELOG_Year", yearId);
    return {
      "(c) LIFELOG_Year":   { relation: [{ id: yearId }] },
      "(c) LIFELOG_Month":  { relation: [{ id: monthId }] },
      "(c) LIFELOG_Weekly": { relation: [{ id: weekId }] },
    };
  } catch (e) { return {}; }
}

async function diaryFetch(request, env, url, ctx) {
  const NOTION_TWEET_KEY = env.NOTION_TWEET_KEY;
  const NOTION_DIARY_KEY = env.NOTION_DIARY_KEY;
  if (!NOTION_TWEET_KEY || !NOTION_DIARY_KEY) {
    return cors(JSON.stringify({ error: "日記用の Notion キー（NOTION_TWEET_KEY / NOTION_DIARY_KEY）がこの Worker にまだ登録されていません" }), 500);
  }
  const path = url.pathname;

    try {
      // ── 1. つぶやき投稿 POST /tweet ────────────────────────────────────────
      if (path === "/tweet" && request.method === "POST") {
        const { text, fileId } = await request.json();

        const properties = {
          title: {
            title: [{ text: { content: text || "" } }],
          },
        };

        if (fileId) {
          properties["Photo"] = {
            files: [{
              type: "file_upload",
              name: "photo.jpg",
              file_upload: { id: fileId },
            }],
          };
        }

        const res = await notionPost(
          "https://api.notion.com/v1/pages",
          NOTION_TWEET_KEY,
          { parent: { database_id: NOTION_TWEET_DB }, properties }
        );
        return cors(JSON.stringify(res));
      }

      // ── 2. 今日のつぶやき取得 GET /tweets?date=YYYY-MM-DD ─────────────────
      if (path === "/tweets" && request.method === "GET") {
        const date = url.searchParams.get("date") || todayJST();
        const startISO = `${date}T00:00:00.000+09:00`;
        const endISO   = `${date}T23:59:59.999+09:00`;

        const res = await notionPost(
          `https://api.notion.com/v1/databases/${NOTION_TWEET_DB}/query`,
          NOTION_TWEET_KEY,
          {
            filter: {
              and: [
                { timestamp: "created_time", created_time: { on_or_after: startISO } },
                { timestamp: "created_time", created_time: { on_or_before: endISO } },
              ],
            },
            sorts: [{ timestamp: "created_time", direction: "ascending" }],
          }
        );
        return cors(JSON.stringify(res));
      }

      // ── 3. ファイルアップロード POST /upload ──────────────────────────────
      if (path === "/upload" && request.method === "POST") {
        const formData = await request.formData();
        const file     = formData.get("file");
        const db       = formData.get("db") || "tweet";
        const apiKey   = db === "diary" ? NOTION_DIARY_KEY : NOTION_TWEET_KEY;

        const initRes = await fetch("https://api.notion.com/v1/file_uploads", {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${apiKey}`,
            "Notion-Version": "2022-06-28",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            filename: file.name || "photo.jpg",
            content_type: file.type || "image/jpeg",
          }),
        });

        if (!initRes.ok) {
          const err = await initRes.text();
          return cors(JSON.stringify({ error: "upload_init_failed", detail: err }), 500);
        }

        const initData  = await initRes.json();
        const uploadId  = initData.id;
        const uploadUrl = initData.upload_url;

        const fileBuffer = await file.arrayBuffer();
        const uploadBody = new FormData();
        uploadBody.append("file", new Blob([fileBuffer], { type: file.type }), file.name);

        const uploadRes = await fetch(uploadUrl, {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${apiKey}`,
            "Notion-Version": "2022-06-28",
          },
          body: uploadBody,
        });

        if (!uploadRes.ok) {
          const err = await uploadRes.text();
          return cors(JSON.stringify({ error: "upload_failed", detail: err }), 500);
        }

        const uploadData = await uploadRes.json();
        return cors(JSON.stringify({ fileId: uploadId, uploadData }));
      }

      // ── 4. LIFELOG_d クエリ GET /diaries?range=week|month|all ───────────
      if (path === "/diaries" && request.method === "GET") {
        const range = url.searchParams.get("range") || "week";
        const now   = new Date();
        let startDate = "";

        if (range === "week") {
          const d = new Date(now);
          d.setDate(d.getDate() - 7);
          startDate = d.toISOString().split("T")[0];
        } else if (range === "month") {
          // month は「直近30日」（グラフ側の期間選択と合わせる）
          const d = new Date(now);
          d.setDate(d.getDate() - 30);
          startDate = d.toISOString().split("T")[0];
        }

        // 1日の画面は「その日の1件」だけ欲しい。date=YYYY-MM-DD があれば、その日だけ取る（全件取得より桁違いに速い）
        const onlyDate = url.searchParams.get("date");
        const oneDay = /^\d{4}-\d{2}-\d{2}$/.test(onlyDate || "");
        // 年・月で絞る：year=2025 や year=2025&month=3（その期間を最後まで取る）
        const qYear = url.searchParams.get("year"), qMonth = url.searchParams.get("month");
        let filter;
        let paged = false;
        if (oneDay) {
          filter = { property: "(A) Date", date: { equals: onlyDate } };
        } else if (/^\d{4}$/.test(qYear || "")) {
          const y = Number(qYear), m = /^(0?[1-9]|1[0-2])$/.test(qMonth || "") ? Number(qMonth) : 0;
          const s = m ? `${y}-${String(m).padStart(2, "0")}-01` : `${y}-01-01`;
          const e = m ? new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10) : `${y}-12-31`;
          filter = { and: [
            { property: "(A) Date", date: { on_or_after: s } },
            { property: "(A) Date", date: { on_or_before: e } },
          ] };
          paged = true;
        } else if (startDate) {
          filter = { property: "(A) Date", date: { on_or_after: startDate } };
        }

        const body = {
          sorts: [{ property: "(A) Date", direction: "descending" }],
          page_size: oneDay ? 10 : 100,
        };
        if (filter) body.filter = filter;
        const qCursor = url.searchParams.get("cursor");
        if (qCursor && !paged) body.start_cursor = qCursor;   // 「もっと見る」：続きの100件

        let res = await notionPost(
          `https://api.notion.com/v1/databases/${NOTION_DIARY_DB}/query`,
          NOTION_DIARY_KEY,
          body
        );
        if (paged) {   // 1年分などは100件を超えるので、続きも取る（最大500件）
          let guard = 0;
          while (res.has_more && res.next_cursor && guard++ < 4) {
            const more = await notionPost(
              `https://api.notion.com/v1/databases/${NOTION_DIARY_DB}/query`,
              NOTION_DIARY_KEY,
              { ...body, start_cursor: res.next_cursor }
            );
            res = { ...more, results: (res.results || []).concat(more.results || []) };
          }
        }
        return cors(JSON.stringify(res));
      }

      // ── 4b. 週・月のまとめ GET /lifelog?kind=weekly|month ──────────────
      if (path === "/lifelog" && request.method === "GET") {
        const kind = url.searchParams.get("kind") === "month" ? "month" : "weekly";
        const dbId = kind === "month" ? "15961552809a8033af17ea5de0bc0db6" : "15961552809a80b4b16fc332b5a09ad4";
        const dateProp = kind === "month" ? "(A)日付" : "日付";
        const res = await notionPost(
          `https://api.notion.com/v1/databases/${dbId}/query`,
          NOTION_DIARY_KEY,
          { sorts: [{ property: dateProp, direction: "descending" }], page_size: 60 }
        );
        return cors(JSON.stringify(res));
      }

      // ── 5. 日記ページ作成 POST /diary ─────────────────────────────────────
      if (path === "/diary" && request.method === "POST") {
        const payload = await request.json();
        const {
          date, title, good1, good2, good3, learning,
          comfort, energy, tags, nextAction,
          fileId, habitProgress, select, genre, body,
        } = payload;

        const properties = {
          title: {
            title: [{ text: { content: title || date || "" } }],
          },
          "(A) Date":    { date: { start: date } },
          "(B) 1グット": { rich_text: [{ text: { content: good1 || "" } }] },
          "(B) 2グット": { rich_text: [{ text: { content: good2 || "" } }] },
          "(B) 3グット": { rich_text: [{ text: { content: good3 || "" } }] },
          "（B）学び":    { rich_text: [{ text: { content: learning || "" } }] },
        };

        if (payload.mood !== undefined && payload.mood !== null) properties["(A)気分"] = { number: Number(payload.mood) };
        if (comfort      !== undefined && comfort !== null) properties["快適度"]        = { number: Number(comfort) };
        if (energy       !== undefined && energy !== null) properties["エネルギー度"]   = { number: Number(energy) };
        if (nextAction)                 properties["Next Action"]    = { select: { name: String(nextAction).replace(/,/g, "、").slice(0, 90) } };
        if (habitProgress !== undefined) properties["(d) Habit進捗"] = { number: Number(habitProgress) };
        if (select       !== undefined) properties["(A)セレクト"]    = { number: Number(select) };

        if (tags && tags.length > 0) {
          properties["感情タグ"] = { multi_select: tags.map(t => ({ name: t })) };
        }
        if (genre && genre.length > 0) {
          properties["(A)ジャンル"] = { multi_select: genre.map(g => ({ name: g })) };
        }

        if (fileId) {
          properties["Bestphoto"] = {
            files: [{
              type: "file_upload",
              name: "photo.jpg",
              file_upload: { id: fileId },
            }],
          };
        }

        const pageBody = { parent: { database_id: NOTION_DIARY_DB }, properties };

        const extraIds = Array.isArray(payload.extraFileIds) ? payload.extraFileIds.filter(x => typeof x === "string").slice(0, 30) : [];
        const imgBlock = (id) => ({ object: "block", type: "image", image: { type: "file_upload", file_upload: { id } } });
        if (body) {
          pageBody.children = [{
            object: "block",
            type: "paragraph",
            paragraph: {
              rich_text: [{ type: "text", text: { content: body } }],
            },
          }];
        }

        if (extraIds.length) pageBody.children = (pageBody.children || []).concat(extraIds.map(imgBlock));
        const res = await notionPost(
          "https://api.notion.com/v1/pages",
          NOTION_DIARY_KEY,
          pageBody
        );
        // 週・月・年へのリレーションは、返事を待たせず裏で付ける
        const link = (async () => {
          try {
            const rel = await lifelogRelations(NOTION_DIARY_KEY, date);
            if (res && res.id && Object.keys(rel).length) {
              await fetch(`https://api.notion.com/v1/pages/${res.id}`, { method: "PATCH",
                headers: { "Authorization": `Bearer ${NOTION_DIARY_KEY}`, "Notion-Version": "2022-06-28", "Content-Type": "application/json" },
                body: JSON.stringify({ properties: rel }) });
            }
          } catch (e) { /* 失敗しても日記は保存済み */ }
        })();
        if (ctx && ctx.waitUntil) ctx.waitUntil(link); else await link;
        return cors(JSON.stringify(res));
      }

      // ── 5b. 日記の編集 POST /diary/update ─────────────────────────────────
      // 送られた項目だけを書き換える（送らなかった項目は触らない）。写真は fileId で差し替え、clearPhoto で外す。
      // body（本文）を送ると、ページ本文の段落を入れ替える。人が保存した日記は AI下書き を外す。
      if (path === "/diary/update" && request.method === "POST") {
        const p = await request.json();
        const id = String(p.id || "");
        if (!/^[a-f0-9\-]{32,36}$/.test(id)) return cors(JSON.stringify({ error: "id が不正です" }), 400);
        const props = {};
        const rt = (s) => ({ rich_text: s ? [{ text: { content: String(s).slice(0, 1900) } }] : [] });
        if (p.title !== undefined)    props["Name"] = { title: [{ text: { content: String(p.title || "").slice(0, 200) } }] };
        if (p.good1 !== undefined)    props["(B) 1グット"] = rt(p.good1);
        if (p.good2 !== undefined)    props["(B) 2グット"] = rt(p.good2);
        if (p.good3 !== undefined)    props["(B) 3グット"] = rt(p.good3);
        if (p.learning !== undefined) props["（B）学び"] = rt(p.learning);
        if (p.comfort !== undefined)  props["快適度"] = { number: p.comfort === null || p.comfort === "" ? null : Number(p.comfort) };
        if (p.energy !== undefined)   props["エネルギー度"] = { number: p.energy === null || p.energy === "" ? null : Number(p.energy) };
        if (p.mood !== undefined)     props["(A)気分"] = { number: p.mood === null || p.mood === "" ? null : Number(p.mood) };
        if (p.nextAction !== undefined) props["Next Action"] = p.nextAction ? { select: { name: String(p.nextAction).slice(0, 90) } } : { select: null };
        if (Array.isArray(p.genre))   props["(A)ジャンル"] = { multi_select: p.genre.map(g => ({ name: String(g) })) };
        if (Array.isArray(p.tags))    props["感情タグ"] = { multi_select: p.tags.map(g => ({ name: String(g) })) };
        if (p.date) {
          props["(A) Date"] = { date: { start: String(p.date).slice(0, 10) } };
          Object.assign(props, await lifelogRelations(NOTION_DIARY_KEY, String(p.date)));
        }
        if (p.fileId) props["Bestphoto"] = { files: [{ type: "file_upload", name: "photo.jpg", file_upload: { id: p.fileId } }] };
        else if (p.clearPhoto) props["Bestphoto"] = { files: [] };
        props["AI下書き"] = { checkbox: p.aiDraft === true };
        const hdr = { "Authorization": `Bearer ${NOTION_DIARY_KEY}`, "Notion-Version": "2022-06-28", "Content-Type": "application/json" };
        const r1 = await fetch(`https://api.notion.com/v1/pages/${id}`, { method: "PATCH", headers: hdr, body: JSON.stringify({ properties: props }) });
        const d1 = await r1.json();
        if (!r1.ok) return cors(JSON.stringify({ error: d1.message || "更新に失敗しました", detail: d1 }), r1.status);
        if (p.body !== undefined) {
          // 本文：いまある段落を消して（ごみ箱へ）、新しい段落を入れ直す
          const lr = await fetch(`https://api.notion.com/v1/blocks/${id}/children?page_size=100`, { headers: hdr });
          const ld = await lr.json();
          if (lr.ok) for (const b of (ld.results || [])) {
            if (b.type === "paragraph") await fetch(`https://api.notion.com/v1/blocks/${b.id}`, { method: "DELETE", headers: hdr });
          }
          const text = String(p.body || "").trim();
          if (text) {
            const chunks = text.split(/\n{2,}|\n/).filter(Boolean).slice(0, 90).map(t => ({ object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: t.slice(0, 1900) } }] } }));
            await fetch(`https://api.notion.com/v1/blocks/${id}/children`, { method: "PATCH", headers: hdr, body: JSON.stringify({ children: chunks }) });
          }
        }
        if (Array.isArray(p.addFileIds) && p.addFileIds.length) {
          const kids = p.addFileIds.filter(x => typeof x === "string").slice(0, 30).map(fid => ({ object: "block", type: "image", image: { type: "file_upload", file_upload: { id: fid } } }));
          await fetch(`https://api.notion.com/v1/blocks/${id}/children`, { method: "PATCH", headers: hdr, body: JSON.stringify({ children: kids }) });
        }
        return cors(JSON.stringify(d1));
      }

      // ── 設定の共有 GET/POST /prefs（端末ごとの設定をやめて、どの端末でも同じ設定にする）────────────
      // 美容ログDBの「種類=設定」ページに、設定のJSONをコードブロックで保存する。POST {key, value} はその1項目だけを書き換える（value:null で削除）
      if (path === "/prefs") {
        const KEY = NOTION_DIARY_KEY, DB = VITA_DB;
        const hdr = { "Authorization": `Bearer ${KEY}`, "Notion-Version": "2022-06-28", "Content-Type": "application/json" };
        const q = await notionPost(`https://api.notion.com/v1/databases/${DB}/query`, KEY,
          { filter: { property: "種類", select: { equals: "設定" } }, page_size: 1 });
        let id = q.results && q.results[0] ? q.results[0].id : null;
        const readAll = async () => {
          if (!id) return {};
          let text = "", cur;
          do {
            const r = await fetch(`https://api.notion.com/v1/blocks/${id}/children?page_size=100${cur ? "&start_cursor=" + cur : ""}`, { headers: hdr });
            const d = await r.json();
            for (const b of (d.results || [])) if (b.type === "code") text += (b.code.rich_text || []).map(t => t.plain_text).join("");
            cur = d.has_more ? d.next_cursor : null;
          } while (cur);
          try { return text ? JSON.parse(text) : {}; } catch (e) { return {}; }
        };
        if (request.method === "GET") return cors(JSON.stringify({ ok: true, prefs: await readAll() }));
        if (request.method === "POST") {
          const { key, value } = await request.json();
          if (typeof key !== "string" || !key || key.length > 80) return cors(JSON.stringify({ error: "key が必要です" }), 400);
          const prefs = await readAll();
          if (value === null || value === undefined) delete prefs[key]; else prefs[key] = value;
          const json = JSON.stringify(prefs);
          if (!id) {
            const c = await notionPost("https://api.notion.com/v1/pages", KEY, { parent: { database_id: DB },
              properties: { "名前": { title: [{ text: { content: "くらしログの設定（全端末で共通。直接は編集しないでください）" } }] }, "種類": { select: { name: "設定" } } } });
            id = c.id;
          } else {
            const r = await fetch(`https://api.notion.com/v1/blocks/${id}/children?page_size=100`, { headers: hdr });
            const d = await r.json();
            for (const b of (d.results || [])) await fetch(`https://api.notion.com/v1/blocks/${b.id}`, { method: "DELETE", headers: hdr });
          }
          const chunks = []; for (let i = 0; i < json.length; i += 2000) chunks.push(json.slice(i, i + 2000));
          await fetch(`https://api.notion.com/v1/blocks/${id}/children`, { method: "PATCH", headers: hdr, body: JSON.stringify({ children: [{ object: "block", type: "code",
            code: { language: "json", rich_text: chunks.slice(0, 90).map(c => ({ type: "text", text: { content: c } })) } }] }) });
          return cors(JSON.stringify({ ok: true }));
        }
      }

      // ── 週・月のふりかえりを保存 POST /lifelog/weekly-note {date, summary, stop, kind:"weekly"|"month"|"year"}（日記→週→月→年のリレーションで該当ページを特定） ──
      // Notionのテンプレート（log-2026-00）にある「Review」「Next」の枠に追記する。枠が無いページ（APIで作った空の週ページなど）には、同じ形の枠を末尾に足す。
      if (path === "/lifelog/weekly-note" && request.method === "POST") {
        const { date, summary, stop, kind } = await request.json();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "") || (!summary && !stop)) return cors(JSON.stringify({ error: "date と内容が必要です" }), 400);
        const relKey = kind === "year" ? "(c) LIFELOG_Year" : kind === "month" ? "(c) LIFELOG_Month" : "(c) LIFELOG_Weekly";
        const rel = await lifelogRelations(NOTION_DIARY_KEY, date);
        const pageId = rel[relKey] && rel[relKey].relation[0] && rel[relKey].relation[0].id;
        if (!pageId) return cors(JSON.stringify({ error: "そのページが見つかりません" }), 500);
        const hdr = { "Authorization": `Bearer ${NOTION_DIARY_KEY}`, "Notion-Version": "2022-06-28", "Content-Type": "application/json" };
        const kids = async (id) => { const r = await fetch(`https://api.notion.com/v1/blocks/${id}/children?page_size=100`, { headers: hdr }); const d = await r.json(); return d.results || []; };
        const plain = (b) => ((b[b.type] || {}).rich_text || []).map(t => t.plain_text).join("").trim().toLowerCase();
        const found = {};   // "review" / "next" → 枠（callout）のID
        const scan = async (id, depth) => {
          const list = await kids(id);
          for (let i = 0; i < list.length; i++) {
            const b = list[i];
            if (b.type === "heading_3" && (plain(b) === "review" || plain(b) === "next") && list[i + 1] && list[i + 1].type === "callout" && !found[plain(b)]) found[plain(b)] = list[i + 1].id;
            else if (depth < 3 && b.has_children && ["toggle", "column_list", "column"].includes(b.type)) await scan(b.id, depth + 1);
          }
        };
        await scan(pageId, 0);
        const day = date.slice(5).replace("-", "/");
        const para = (text) => ({ object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: String(text).slice(0, 1900) } }] } });
        const items = [["review", "Review", summary ? `${day} ${summary}` : ""], ["next", "Next", stop ? `${day} やめること：${stop}` : ""]];
        for (const [key, label, text] of items) {
          if (!text) continue;
          if (found[key]) {
            await fetch(`https://api.notion.com/v1/blocks/${found[key]}/children`, { method: "PATCH", headers: hdr, body: JSON.stringify({ children: [para(text)] }) });
          } else {
            await fetch(`https://api.notion.com/v1/blocks/${pageId}/children`, { method: "PATCH", headers: hdr, body: JSON.stringify({ children: [
              { object: "block", type: "heading_3", heading_3: { rich_text: [{ type: "text", text: { content: label } }], color: "blue" } },
              { object: "block", type: "callout", callout: { icon: { type: "emoji", emoji: "💭" }, rich_text: [{ type: "text", text: { content: String(text).slice(0, 1900) } }] } },
            ] }) });
          }
        }
        return cors(JSON.stringify({ ok: true }));
      }

      // ── 美容ログ（状態JSON・経過写真・ダウンタイム記録）────────────────────────
      if (path.startsWith("/vita/")) {
        const KEY = NOTION_DIARY_KEY, DB = VITA_DB;
        const hdr = { "Authorization": `Bearer ${KEY}`, "Notion-Version": "2022-06-28", "Content-Type": "application/json" };
        const rtext = (s) => ({ rich_text: s ? [{ text: { content: String(s).slice(0, 1900) } }] : [] });
        const findState = async () => {
          const q = await notionPost(`https://api.notion.com/v1/databases/${DB}/query`, KEY,
            { filter: { property: "種類", select: { equals: "状態" } }, page_size: 1 });
          return q.results && q.results[0] ? q.results[0].id : null;
        };
        if (path === "/vita/state" && request.method === "GET") {
          const id = await findState();
          if (!id) return cors(JSON.stringify({ state: null }));
          let text = "", cur;
          do {
            const r = await fetch(`https://api.notion.com/v1/blocks/${id}/children?page_size=100${cur ? "&start_cursor=" + cur : ""}`, { headers: hdr });
            const d = await r.json();
            for (const b of (d.results || [])) if (b.type === "code") text += (b.code.rich_text || []).map(t => t.plain_text).join("");
            cur = d.has_more ? d.next_cursor : null;
          } while (cur);
          return cors(JSON.stringify({ state: text || null }));
        }
        if (path === "/vita/state" && request.method === "POST") {
          const { json } = await request.json();
          if (typeof json !== "string") return cors(JSON.stringify({ error: "json が必要です" }), 400);
          let id = await findState();
          if (!id) {
            const c = await notionPost("https://api.notion.com/v1/pages", KEY, { parent: { database_id: DB },
              properties: { "名前": { title: [{ text: { content: "vita-state（美容アプリの状態。直接は編集しないでください）" } }] }, "種類": { select: { name: "状態" } } } });
            id = c.id;
          } else {
            const r = await fetch(`https://api.notion.com/v1/blocks/${id}/children?page_size=100`, { headers: hdr });
            const d = await r.json();
            for (const b of (d.results || [])) await fetch(`https://api.notion.com/v1/blocks/${b.id}`, { method: "DELETE", headers: hdr });
          }
          const chunks = []; for (let i = 0; i < json.length; i += 2000) chunks.push(json.slice(i, i + 2000));
          const blocks = [];
          for (let i = 0; i < chunks.length; i += 90) blocks.push({ object: "block", type: "code",
            code: { language: "json", rich_text: chunks.slice(i, i + 90).map(c => ({ type: "text", text: { content: c } })) } });
          for (let i = 0; i < blocks.length; i += 50)
            await fetch(`https://api.notion.com/v1/blocks/${id}/children`, { method: "PATCH", headers: hdr, body: JSON.stringify({ children: blocks.slice(i, i + 50) }) });
          return cors(JSON.stringify({ ok: true, size: json.length }));
        }
        if (path === "/vita/photos" && request.method === "GET") {
          const out = []; let cur;
          do {
            const q = await notionPost(`https://api.notion.com/v1/databases/${DB}/query`, KEY, {
              filter: { or: [{ property: "種類", select: { equals: "写真" } }, { property: "種類", select: { equals: "ダウンタイム" } }] },
              sorts: [{ property: "日付", direction: "descending" }], page_size: 100, ...(cur ? { start_cursor: cur } : {}) });
            for (const p of q.results) {
              const pr = p.properties, f = (pr["写真"]?.files || [])[0];
              out.push({ id: p.id, kind: pr["種類"]?.select?.name || "", date: pr["日付"]?.date?.start || "", area: pr["部位"]?.select?.name || "",
                procedure: (pr["施術名"]?.rich_text || []).map(t => t.plain_text).join(""), memo: (pr["メモ"]?.rich_text || []).map(t => t.plain_text).join(""),
                url: f ? (f.file?.url || f.external?.url || "") : "" });
            }
            cur = q.has_more ? q.next_cursor : null;
          } while (cur && out.length < 600);
          return cors(JSON.stringify({ results: out }));
        }
        // ── ヘルスケア（iPhoneのショートカットから、歩数・睡眠・体重・消費エネルギーを1日1行で受け取る）──
        if (path === "/vita/health" && request.method === "GET") {
          const q = await notionPost(`https://api.notion.com/v1/databases/${DB}/query`, KEY, {
            filter: { property: "種類", select: { equals: "ヘルスケア" } },
            sorts: [{ property: "日付", direction: "descending" }], page_size: 60 });
          const out = q.results.map(p => {
            let j = {}; try { j = JSON.parse((p.properties["メモ"]?.rich_text || []).map(t => t.plain_text).join("") || "{}"); } catch (e) {}
            return { id: p.id, date: p.properties["日付"]?.date?.start || "", steps: j.steps ?? null, sleep: j.sleep ?? null, weight: j.weight ?? null, energy: j.energy ?? null, fat: j.fat ?? null, hr: j.hr ?? null, period: j.period ?? null };
          });
          return cors(JSON.stringify({ results: out }));
        }
        if (path === "/vita/health" && request.method === "POST") {
          const p = await request.json().catch(() => ({}));
          const num = v => { const n = Number(String(v ?? "").replace(/[^0-9.\-]/g, "")); return String(v ?? "").trim() !== "" && isFinite(n) ? n : null; };
          const jst = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
          const date = /^\d{4}-\d\d-\d\d/.test(String(p.date || "")) ? String(p.date).slice(0, 10) : jst;
          let fat = num(p.fat); if (fat !== null && fat > 0 && fat <= 1) fat = Math.round(fat * 1000) / 10;   // 0.215 → 21.5%
          let per = num(p.period); if (per !== null) per = per > 0 ? 1 : 0;
          // データがない日は「合計」が0になって届く。0は「なし」として無視する（本当の値を0で上書きしない）。月経だけは0（なし）に意味がある
        const pos = v => (v !== null && v > 0 ? v : null);
        // 睡眠は時間で受ける。24を超える値は秒で届いたとみなして時間に直す（ショートカットの合計が秒で出るため）
        const sleepH = v => (v !== null && v > 24 ? Math.round(v / 360) / 10 : v);
        if (fat !== null && fat <= 0) fat = null;
        const vals = { steps: pos(num(p.steps)), sleep: sleepH(pos(num(p.sleep))), weight: pos(num(p.weight)), energy: pos(num(p.energy)), fat, hr: pos(num(p.hr)), period: per };
          if (Object.values(vals).every(v => v === null)) return cors(JSON.stringify({ error: "歩数・睡眠・体重・体脂肪率・心拍数・月経のどれかを入れてください（0や空は無視します）", 届いた中身: Object.fromEntries(Object.entries(p).filter(([k]) => ["date","steps","sleep","weight","fat","hr","period","energy"].includes(k)).map(([k, v]) => [k, typeof v === "object" ? "（" + (Array.isArray(v) ? "リスト" : "辞書") + "）" : String(v).slice(0, 40)])), 届いたキー: Object.keys(p) }), 400);
          const ex = await notionPost(`https://api.notion.com/v1/databases/${DB}/query`, KEY, {
            filter: { and: [{ property: "種類", select: { equals: "ヘルスケア" } }, { property: "日付", date: { equals: date } }] }, page_size: 1 });
          let cur = {}; const old = ex.results[0];
          if (old) { try { cur = JSON.parse((old.properties["メモ"]?.rich_text || []).map(t => t.plain_text).join("") || "{}"); } catch (e) {} }
          for (const k of Object.keys(vals)) if (vals[k] !== null) cur[k] = vals[k];
          const memo = JSON.stringify(cur);
          if (old) {
            await fetch(`https://api.notion.com/v1/pages/${old.id}`, { method: "PATCH", headers: hdr, body: JSON.stringify({ properties: { "メモ": rtext(memo) } }) });
            return cors(JSON.stringify({ ok: true, updated: true, date, ...cur }));
          }
          await notionPost("https://api.notion.com/v1/pages", KEY, { parent: { database_id: DB }, properties: {
            "名前": { title: [{ text: { content: "ヘルスケア " + date } }] }, "種類": { select: { name: "ヘルスケア" } },
            "日付": { date: { start: date } }, "メモ": rtext(memo) } });
          return cors(JSON.stringify({ ok: true, created: true, date, ...cur }));
        }
        if (path === "/vita/photo" && request.method === "POST") {
          const p = await request.json();
          const kind = p.kind === "downtime" ? "ダウンタイム" : "写真";
          const props = {
            "名前": { title: [{ text: { content: (p.procedure ? p.procedure + " " : "") + (p.date || "") } }] },
            "種類": { select: { name: kind } },
            "日付": { date: { start: String(p.date || "").slice(0, 10) } },
            "部位": p.area === "body" ? { select: { name: "からだ" } } : { select: { name: "顔" } },
            "施術名": rtext(p.procedure), "メモ": rtext(p.memo),
          };
          if (p.fileId) props["写真"] = { files: [{ type: "file_upload", name: "photo.jpg", file_upload: { id: p.fileId } }] };
          const c = await notionPost("https://api.notion.com/v1/pages", KEY, { parent: { database_id: DB }, properties: props });
          const f = (c.properties["写真"]?.files || [])[0];
          return cors(JSON.stringify({ id: c.id, url: f ? (f.file?.url || "") : "" }));
        }
        if (path === "/vita/photo/delete" && request.method === "POST") {
          const { id } = await request.json();
          if (!/^[a-f0-9\-]{32,36}$/.test(String(id || ""))) return cors(JSON.stringify({ error: "id が不正です" }), 400);
          await fetch(`https://api.notion.com/v1/pages/${id}`, { method: "PATCH", headers: hdr, body: JSON.stringify({ archived: true }) });
          return cors(JSON.stringify({ ok: true }));
        }
        return cors(JSON.stringify({ error: "not found" }), 404);
      }

      // ── 5d. 週・月・年へ未紐づけの日記をまとめて紐づける POST /diary/relink ──────────
      if (path === "/diary/relink" && request.method === "POST") {
        const q = await notionPost(`https://api.notion.com/v1/databases/${NOTION_DIARY_DB}/query`, NOTION_DIARY_KEY, {
          filter: { and: [
            { property: "(c) LIFELOG_Weekly", relation: { is_empty: true } },
            { property: "(A) Date", date: { on_or_after: "2025-01-01" } },
          ] }, page_size: 50 });
        let ok = 0, ng = 0;
        for (const pg of (q.results || [])) {
          const d = pg.properties?.["(A) Date"]?.date?.start;
          const rel = await lifelogRelations(NOTION_DIARY_KEY, d);
          if (!rel["(c) LIFELOG_Weekly"]) { ng++; continue; }
          await fetch(`https://api.notion.com/v1/pages/${pg.id}`, { method: "PATCH",
            headers: { "Authorization": `Bearer ${NOTION_DIARY_KEY}`, "Notion-Version": "2022-06-28", "Content-Type": "application/json" },
            body: JSON.stringify({ properties: rel }) });
          ok++;
        }
        return cors(JSON.stringify({ ok, ng, more: !!q.has_more }));
      }

      // ── 5c. 日記の本文 GET /diary/:id（編集画面で読む） ───────────────────
      const bodyMatch = path.match(/^\/diary\/([a-f0-9\-]{32,36})$/);
      if (bodyMatch && request.method === "GET") {
        const hdr = { "Authorization": `Bearer ${NOTION_DIARY_KEY}`, "Notion-Version": "2022-06-28" };
        const lr = await fetch(`https://api.notion.com/v1/blocks/${bodyMatch[1]}/children?page_size=100`, { headers: hdr });
        const ld = await lr.json();
        if (!lr.ok) return cors(JSON.stringify({ error: ld.message || "読み込めません" }), lr.status);
        const text = (ld.results || []).filter(b => b.type === "paragraph").map(b => (b.paragraph.rich_text || []).map(t => t.plain_text).join("")).join("\n");
        const photos = (ld.results || []).filter(b => b.type === "image").map(b => (b.image.file && b.image.file.url) || (b.image.external && b.image.external.url) || "").filter(Boolean);
        return cors(JSON.stringify({ id: bodyMatch[1], body: text, photos }));
      }

      // ── 6. 日記削除 DELETE /diary/:id ─────────────────────────────────────
      // Notion はページを物理削除できないため、archived: true にしてゴミ箱送りにする。
      const deleteMatch = path.match(/^\/diary\/([a-f0-9\-]+)$/);
      if (deleteMatch && request.method === "DELETE") {
        const pageId = deleteMatch[1];
        const res = await fetch(`https://api.notion.com/v1/pages/${pageId}`, {
          method: "PATCH",
          headers: {
            "Authorization": `Bearer ${NOTION_DIARY_KEY}`,
            "Notion-Version": "2022-06-28",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ archived: true }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(JSON.stringify(data));
        return cors(JSON.stringify({ ok: true, id: pageId }));
      }

      return cors(JSON.stringify({ error: "not_found" }), 404);

    } catch (e) {
      return cors(JSON.stringify({ error: e.message }), 500);
    }
}

// ---------- 日記用の補助関数 ----------

async function notionPost(url, apiKey, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Notion-Version": "2022-06-28",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(JSON.stringify(data));
  return data;
}

function todayJST() {
  return new Date(Date.now() + 9 * 60 * 60 * 1000)
    .toISOString()
    .split("T")[0];
}


// ============================================================
//  取引候補の「受け取り窓口」  /inbox
//  ・通知・メール・明細を「観測」として受け取り、実際の支払い1件につき1行にまとめる（重複防止）
//  ・確実なものだけプログラムで決め、迷うものは AI待ち / 重複の疑い にして人かAIに回す
//  ・主台帳（家計簿DB）に書くのは、人が「確定」したときだけ（/inbox/confirm）
//  Secret：INBOX_KEY（ショートカット・Gmail取込が使う書き込み専用の鍵。未登録のあいだ窓口は閉じている）
// ============================================================
const INBOX_DB_DEFAULT = "43a61552809a813d8c60fb31d3013073";
const IB = {
  title: "お店・メモ", date: "日付", amount: "金額", cat: "カテゴリー", sub: "サブカテゴリー",
  acct: "口座", from: "取得元", state: "状態", conf: "確信度", basis: "根拠", kind: "種別",
  method: "支払い手段", keys: "観測キー", by: "判定元", link: "結びつけ先", tx: "確定した取引",
};
const PLACEHOLDER = "(確認中)";
const OPEN_STATES = ["AI待ち", "未確認", "重複の疑い", "確定"];   // 結びつけ候補を探す対象（確定済みも含めて二重登録を防ぐ）

const CARDS = { rakuten: "楽天カード", view: "ビューカード", jq: "JQカード", meru: "メルカード", company: "会社ゴールド", smbc: "三井住友カード" };
const BANKS = ["楽天銀行", "東京スター銀行", "福岡銀行", "西日本シティ銀行", "三井住友銀行"];

// 取り込み元の一覧。family が同じものだけ「同じ取引」として結びつけ得る
const SOURCES = {};
for (const [k, name] of Object.entries(CARDS)) {
  for (const s of ["push", "mail", "wallet"]) SOURCES[`${k}_${s}`] = { family: k, method: name, stage: 0, from: s === "mail" ? "Gmail" : "通知" };
  SOURCES[`${k}_stmt`] = { family: k, method: name, stage: 1, from: "カード明細" };
}
// JQカード＝エポスカード（同じカード）。epos_◯◯ という名前で送られても JQカード として扱う
for (const s of ["push", "mail", "wallet", "stmt"]) SOURCES[`epos_${s}`] = SOURCES[`jq_${s}`];
SOURCES.view_sokuho = { ...SOURCES.view_mail, from: "Gmail" };   // ビューカード速報メール
SOURCES.view_kakuho = { family: "view", method: "ビューカード", stage: 1, from: "Gmail" };   // ビューカード確報メール
SOURCES.rakutenpay_push = { family: "rakuten", method: "楽天カード", stage: 0, from: "通知", pay: "楽天ペイ" };   // 楽天ペイアプリの支払い通知（ショートカット）
SOURCES.rakutenpay_mail = { family: "rakuten", method: "楽天カード", stage: 0, from: "Gmail", pay: "楽天ペイ" };
SOURCES.paypay_mail = { family: null, method: "PayPay", stage: 0, from: "Gmail" };   // PayPayの送金受取りメール（Gmail取込。受け取りのみ）
SOURCES.paypay_push = { family: null, method: "PayPay", stage: 0, from: "通知" };
SOURCES.suica_push = { family: null, method: "Suica", stage: 0, from: "通知", noAcct: true };   // Suicaアプリ（Wallet）の利用通知。乗車1回ごとに交通費として記録する
SOURCES.wallet_suica = { family: null, method: "Suica", stage: 0, from: "通知", ignore: true };   // Suicaは「チャージ」で数える方式。使った分は記録しない
SOURCES.bank_in = { family: null, method: null, stage: 0, from: "銀行", bank: true };
SOURCES.bank_out = { family: null, method: null, stage: 0, from: "銀行", bank: true };
SOURCES.manual = { family: null, method: null, stage: 0, from: "手入力" };

// 支出にしない（資金移動）と判定できる銀行出金の相手
const CHARGE_RE = /楽天ペイ\s*残高\s*チャージ|楽天ペイ.{0,6}チャージ|ラクテンペイ.{0,6}チャージ/;   // 楽天ペイへのチャージは資金移動（使った分を数える）
const TRANSFER_RE = /楽天カード|ラクテンカード|ビュー|VIEW|JQ|メルカード|メルペイ|エポス|EPOS|ペイペイ|PayPay|Suica|スイカ|JRE|三井住友カード|SMBCカード/i;
const INVEST_RE = /楽天証券|ラクテンショウケン/;
const SUICA_RE = /Suica|スイカ|JR東日本|ＪＲ東日本/i;

// 買うものによってカテゴリが変わる店（何でも売っている店）。ルールで自動決定せず、いつも人に残す。normStore済みの文字列に当てる
const MIXED_STORE_RE = /ハンズ|ロフト|ドンキ|ドンキホーテ|イオン|無印|ダイソー|キャンドゥ|セリア|ヨドバシ|ビックカメラ|amazon|アマゾン|楽天市場|楽天ブックス|yahoo|ヤフー|メルカリ|スギ薬局|サンドラッグ|マツモトキヨシ|ウエルシア|ココカラ|ツルハ|ドラッグ|ホームセンター|ニトリ|イトーヨーカドー|ヨーカドー|西友/;

function normStore(s) {
  return (s || "").normalize("NFKC").toLowerCase().replace(/[\s・\-_()\[\]【】「」*＊.,、。]/g, "");
}
function scrub(s, n = 200) {
  return String(s ?? "").replace(/\d{8,}/g, "…").slice(0, n);   // カード番号などの長い数字は残さない
}
function rt(s) { return { rich_text: s ? [{ text: { content: String(s).slice(0, 1900) } }] : [] }; }
function sel(name) { return name ? { select: { name } } : { select: null }; }
function dateJST(at) {
  if (!at) return todayJST();
  let s = String(at).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  s = s.replace(" ", "T").replace(/\//g, "-");
  if (!/(Z|[+-]\d{2}:?\d{2})$/.test(s)) s += "+09:00";   // タイムゾーンが無ければ日本時間とみなす
  const d = new Date(s);
  if (isNaN(d)) throw new Error("at（日時）を読み取れません: " + at);
  return new Date(d.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}
function dayDiff(a, b) {
  return Math.abs((Date.parse(a + "T00:00:00Z") - Date.parse(b + "T00:00:00Z")) / 86400000);
}
async function shortHash(text) {
  const b = await sha256(text);
  return Array.from(b.slice(0, 8)).map((x) => x.toString(16).padStart(2, "0")).join("");
}
function inboxDb(env) { return env.DB_INBOX || INBOX_DB_DEFAULT; }

function readRow(p) {
  const g = (n) => p.properties[n];
  const text = (n) => (g(n)?.rich_text || []).map((x) => x.plain_text).join("");
  const keys = [...text(IB.keys).matchAll(/\[([^\]]+)\]/g)].map((m) => m[1]);
  return {
    id: p.id,
    url: p.url,
    created: p.created_time,
    store: (g(IB.title)?.title || []).map((x) => x.plain_text).join(""),
    date: g(IB.date)?.date?.start || "",
    amount: g(IB.amount)?.number ?? null,
    category: text(IB.cat),
    subcategory: text(IB.sub),
    account: text(IB.acct),
    from: g(IB.from)?.select?.name || "",
    state: g(IB.state)?.select?.name || "",
    confidence: g(IB.conf)?.select?.name || "",
    basis: text(IB.basis),
    kind: g(IB.kind)?.select?.name || "",
    method: g(IB.method)?.select?.name || "",
    keys,
    srcs: keys.map((k) => k.split(":")[0]),
    by: g(IB.by)?.select?.name || "",
    link: text(IB.link),
    tx: g(IB.tx)?.url || "",
  };
}

// ---------- 確実なものだけプログラムで決めるルール表（過去の確定済み家計簿から作る） ----------
const ruleCache = { ts: 0, map: null };
async function getRules(env) {
  if (ruleCache.map && Date.now() - ruleCache.ts < 3 * 60 * 1000) return ruleCache.map;
  const titleProp = await getTitleProp(env, env.DB_TX);
  const dateProp = await findDateProp(env, env.DB_TX);
  const cats = await getCategories(env);
  const since = new Date(Date.now() - 200 * 86400000).toISOString().slice(0, 10);
  const txs = await queryAll(env, env.DB_TX, { property: dateProp, date: { on_or_after: since } });
  const stat = {};
  for (const t of txs) {
    const title = (t.properties[titleProp]?.title || []).map((x) => x.plain_text).join("");
    const catId = t.properties[P.category]?.relation?.[0]?.id;
    const cat = catId && cats.byId[catId]?.name;
    if (!title || !cat || title === cat) continue;
    const key = normStore(title);
    if (!key) continue;
    const nc = normCat(cat, t.properties[P.subcat]?.select?.name || "");
    const sub = nc.subcategory;
    const e = (stat[key] ||= { n: 0, cats: {}, subs: {} });
    e.n++; e.cats[nc.category] = (e.cats[nc.category] || 0) + 1; e.subs[sub] = (e.subs[sub] || 0) + 1;
  }
  // 確認画面で確定した行（取引候補）からも覚える。店名は明細の元の表記のまま（半角カナ等でも同じ店と分かる）。
  //  ・人が決めた／直したもの（判定元=人）は重み3 … 1回で覚える（人の判断を優先）
  //  ・AIやルールで入れたものは重み1 … 3回同じ結果になったら覚える
  const user = {};
  const inboxRows = (await queryAll(env, inboxDb(env), { property: IB.state, select: { equals: "確定" } })).map(readRow);
  for (const r of inboxRows) {
    if (!r.store || r.store === PLACEHOLDER || !r.category || r.kind !== "支出") continue;
    const key = normStore(r.store);
    if (!key) continue;
    const w = r.by === "人" ? 3 : 1;
    Object.assign(r, { category: normCat(r.category, r.subcategory).category, subcategory: normCat(r.category, r.subcategory).subcategory });
    const e = (stat[key] ||= { n: 0, cats: {}, subs: {} });
    e.n += w; e.cats[r.category] = (e.cats[r.category] || 0) + w; e.subs[r.subcategory || ""] = (e.subs[r.subcategory || ""] || 0) + w;
    if (r.by === "人") { const u = (user[key] ||= { cats: {}, subs: {}, n: 0 }); u.n++; u.cats[r.category] = (u.cats[r.category] || 0) + 1; u.subs[r.subcategory || ""] = (u.subs[r.subcategory || ""] || 0) + 1; }
  }
  const map = {};
  for (const [k, e] of Object.entries(stat)) {
    const cs = Object.keys(e.cats);
    if (e.n < 3 || cs.length !== 1) continue;          // 重み3以上、かつ常に同じカテゴリのときだけ「確実」
    const ss = Object.keys(e.subs);
    map[k] = { cat: cs[0], sub: ss.length === 1 ? ss[0] : "", n: e.n };
  }
  // 人が決めた分は1回で覚える。ただし、同じ店で結果がばらつくもの（東急ハンズのように美容品の日も雑貨の日もある店）は
  // 覚えず、毎回人に残す。人どうし・人とAIで食い違っていたら「ばらつく店」とみなして覚えない。
  for (const [k, u] of Object.entries(user)) {
    const all = Object.keys(stat[k]?.cats || {});
    if (Object.keys(u.cats).length !== 1 || all.length !== 1) { delete map[k]; continue; }
    const ss = Object.keys(u.subs);
    map[k] = { cat: all[0], sub: ss.length === 1 ? ss[0] : "", n: u.n };
  }
  for (const k of Object.keys(map)) if (MIXED_STORE_RE.test(k)) delete map[k];   // 何でも売っている店は、いつも人に残す
  ruleCache.map = map; ruleCache.ts = Date.now();
  return map;
}

// 観測の仕分け：種別と、確実に決められる分の扱い
function classifyObs(src, o) {
  const text = `${o.store || ""} ${o.raw || ""}`;
  const meta = SOURCES[src];
  if (src === "paypay_mail") return { kind: o.income ? "収入" : "要判定" };
  if (src === "paypay_push") {
    if (o.refund) return { kind: "収入" };
    if (/ポイント運用/.test(text)) return { kind: "資金移動", sure: true, why: "PayPayポイント運用（ポイントの運用でありお金の支出ではない）" };
    if (/チャージ|入金|残高/.test(text) && !/お支払い|支払い/.test(text)) return { kind: "資金移動", sure: true, why: "PayPayへのチャージ（支出にしない）" };
    return { kind: "支出" };
  }
  if (src === "bank_out") {
    if (TRANSFER_RE.test(text)) return { kind: "資金移動", sure: true, why: "カード代金・チャージ等の引き落とし（支出にしない）" };
    return { kind: "要判定" };
  }
  if (src === "bank_in") return { kind: "収入" };
  if (src === "manual") return { kind: "要判定" };
  if (src === "suica_push") return { kind: "支出" };
  if (meta?.family) {
    if (/Suica|スイカ|モバイルSuica/i.test(text)) return { kind: "資金移動", sure: true, why: "Suicaへのチャージ（使った分を乗車の通知で数えるため、支出にしない）" };
    if (CHARGE_RE.test(text)) return { kind: "資金移動", sure: true, why: "楽天ペイ残高へのチャージ（使った分を数えるため支出にしない）" };
    if (INVEST_RE.test(text)) return { kind: "投資" };
    return { kind: "支出" };
  }
  return { kind: "要判定" };
}

// ---------- 受け取り（ショートカット・Gmail取込・明細取込が呼ぶ） ----------
async function inboxPush(request, env, ctx) {
  if (!env.INBOX_KEY) return json({ ok: false, error: "窓口はまだ閉じています（Secret INBOX_KEY が未登録）" }, 503);
  const a = await sha256(request.headers.get("X-Inbox-Key") || ""), b = await sha256(String(env.INBOX_KEY));
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  if (diff !== 0) {
    ctx.waitUntil(logInbox(env, { result: "unauthorized（X-Inbox-Key が違う）" }));
    return json({ ok: false, error: "unauthorized" }, 401);
  }

  const body = await request.json().catch(() => null);
  if (!body) {
    ctx.waitUntil(logInbox(env, { result: "本文がJSONではない" }));
    return json({ ok: false, error: "JSON が不正です" }, 400);
  }
  const seen = { source: String(body.source || ""), text: scrub(body.text || "", 120) };
  const res = await inboxIngest(env, body);
  // 新しい明細が入ったら、登録した端末にすぐ知らせる（重複・資金移動は知らせない）
  const r = await res.clone().json().catch(() => ({}));
  if (seen.source === "suica_push" || (seen.source === "paypay_push" && r.action === "ignored")) ctx.waitUntil(logInbox(env, { ...seen, result: r.action || r.error || "不明", reason: r.reason }));
  if (["created", "flagged", "recorded"].includes(r.action) && r.state !== "対象外") {
    ctx.waitUntil(pushAll(env).catch((e) => console.log("push failed: " + e.message)));
  }
  return res;
}

// 届いた通知の控え（直近10件）。「届いていない」のか「届いて捨てた」のかを後から確かめる用
async function logInbox(env, entry) {
  try {
    const log = (await pushPrefs(env)).inboxlog || [];
    const at = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 19);
    if (entry.result.startsWith("unauthorized") && log[0]?.result === entry.result && log[0].at.slice(0, 16) === at.slice(0, 16)) return;
    await pushPrefs(env, "inboxlog", [{ at, ...entry }, ...log].slice(0, 10));
  } catch (e) { console.log("inbox log failed: " + e.message); }
}

// 受け取り処理の本体。ショートカット・Gmail取込（鍵つき窓口）と、AIの個別取り込み（/inbox/import）が同じ道を通る。
// ＝ 同じ観測キーの二重取り込み防止・結びつけ・家計簿本体との突き合わせが、誰が入れても必ず働く
async function inboxIngest(env, body) {
  const src = String(body.source || "");
  const meta = SOURCES[src];
  if (!meta) return json({ ok: false, error: "source が不明です", sources: Object.keys(SOURCES) }, 400);
  // 通知の全文（text）だけが送られてきた場合は、ここで金額・店名・決済番号を取り出す（PayPay等の通知用）。
  // お得情報などの通知を取引と誤読しないよう、「決済／チャージが完了」と「金額：○○円」の両方がある通知だけを読む。それ以外は無視する。
  if (src === "suica_push" && body.text && (body.amount == null || body.amount === "")) {
    // Walletの通知：「My Suica / ¥150 (交通機関) / 京急川崎駅 → 鶴見市場駅 / 新しい残高は ¥1,100 です。」
    const t0 = String(body.text).replace(/\u3000/g, " ");
    if (/チャージ|入金|オートチャージ/.test(t0)) return json({ ok: true, action: "ignored", reason: "Suicaへのチャージ（乗車・利用の通知で数える）" });
    const t = t0.replace(/(?:新しい)?残高は\s*[¥￥]?\s*[\d,，]+(?:\s*円)?(?:\s*です)?。?/g, "");   // 残高は金額にしない（「移動中　残高は¥1,640」の通知は金額なしとして無視される）
    const ym = t.match(/[¥￥]\s*([\d,，]+)/);
    if (!ym) return json({ ok: true, action: "ignored", reason: "金額が読み取れない通知のため無視" });
    body.amount = ym[1];
    const rt0 = t.match(/([^\s→➔>＞\n]+?)\s*[→➔＞>]\s*([^\s\n]+)/);
    const strip = (x) => String(x).replace(/駅$/, "");
    if (/交通機関/.test(t) && rt0) { body._ride = true; if (!body.store) body.store = `Suica ${strip(rt0[1])}→${strip(rt0[2])}`; }
    else {
      const mm = t.match(/[(（]([^)）]+)[)）]/);
      if (!body.store) body.store = mm ? mm[1] : "Suica";
    }
    if (!body.raw) body.raw = t0.replace(/\s+/g, " ").slice(0, 200);
  }
  if (body.text && (body.amount == null || body.amount === "")) {
    const t = String(body.text).replace(/\u3000/g, " ");
    // PayPayで人に送ったお金：相手側の「受け取り完了」通知が自分の端末にも届く。
    // 「○○さんが1,000円を（自動で）受け取りました」＝自分が送った分。自分の支出として数える（友達が先に払った分を払った＝本人の回答）。
    const sent = t.match(/([^\s\r\n]{1,30}?)さんが\s*([\d,，]+)\s*円を(?:自動で)?受け取りました/);
    if (sent && src === "paypay_push") {
      body.amount = sent[2];
      if (!body.store) body.store = sent[1].replace(/^.*受け取り完了/, "").trim();
      body._send = true;
      if (!body.raw) body.raw = t.replace(/\s+/g, " ").slice(0, 200);
    }
    // PayPayの返金：「1,352円の返金が完了しました」。支払いの取り消し・返金分なので、種別は収入（戻ってきたお金）として登録し、元の支払いと突き合わせる
    const refund = t.match(/([\d,，]+)\s*円の返金が完了/);
    if (refund && src === "paypay_push") {
      body.amount = refund[1];
      if (!body.store) body.store = "PayPay返金";
      body._refund = true;
      if (!body.raw) body.raw = t.replace(/\s+/g, " ").slice(0, 200);
    }
    // PayPay残高へのチャージ：「PayPay残高を10,000円チャージしました（取引番号：…）」＝資金移動（対象外）
    const chg = t.match(/PayPay残高を\s*([\d,，]+)\s*円チャージしました/);
    if (chg && src === "paypay_push") {
      body.amount = chg[1];
      if (!body.store) body.store = "PayPay残高チャージ";
      body._charge = true;
      if (!body.raw) body.raw = t.replace(/\s+/g, " ").slice(0, 200);
    }
    // ネット注文などの通知：「支払いを受け付けました」。金額の見出しが無い書き方もあるので、本文の金額を拾う
    const accepted = src === "paypay_push" && /支払い?を受け付けました/.test(t);
    const done = accepted || body._send || body._refund || body._charge || /決済が完了|支払いが完了|お支払いが完了|取引が完了|チャージが完了|チャージしました|チャージ完了/.test(t);
    let m1 = t.match(/金額\s*[:：]\s*[¥￥]?\s*([\d,，]+)\s*円/);
    if (!m1 && accepted) {
      const plain = t.replace(/残高[はが:：\s]*[¥￥]?\s*[\d,，]+\s*円?/g, "");
      m1 = plain.match(/([\d,，]+)\s*円/) || plain.match(/[¥￥]\s*([\d,，]+)/);
    }
    if (!done || (!m1 && !body._send && !body._refund && !body._charge)) return json({ ok: true, action: "ignored", reason: "取引の通知ではないため無視（お知らせ・お得情報など）" });
    if (!body._send && !body._refund && !body._charge) body.amount = m1[1];
    const m2 = t.match(/(?:店舗名|お店|加盟店)\s*[:：]\s*([^\r\n]+)/);
    if (m2 && !body.store) body.store = m2[1].trim();
    const m3 = t.match(/(?:決済番号|取引番号|お取引番号)\s*[:：]\s*([0-9A-Za-z-]{6,})/);
    if (m3 && !body.id) body.id = m3[1];
    if (!body.raw) body.raw = t.replace(/\s+/g, " ").slice(0, 200);
  }
  const amount = Math.round(Number(String(body.amount ?? "").replace(/[,，円¥￥\s]/g, "")));
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) return json({ ok: false, error: "amount が正しくありません" }, 400);
  if (meta.ignore) return json({ ok: true, action: "ignored", reason: "Suicaの使用分は記録しない方式（チャージで数える）" });
  let method = meta.method;
  if (meta.bank) {
    method = String(body.method || "");
    if (!BANKS.includes(method)) return json({ ok: false, error: "method に銀行名が必要です", banks: BANKS }, 400);
  }
  const date = dateJST(body.at);
  const store = scrub(body.store, 100).trim();
  const raw = scrub(body.raw, 200);
  const o = { store, raw, amount, date, method, src, id: body.id ? String(body.id).slice(0, 120) : null, send: !!body._send, ride: !!body._ride, refund: !!body._refund, income: src === "paypay_mail" && body.dir === "in" };

  // ① 同じ観測を2回取り込まない
  const minute = String(body.at || date).slice(0, 16);
  // 返金は元の支払いと同じ取引番号で届く。観測キーは別にして、元の支払いが「全額返金」なら両方とも対象外にする（差し引きゼロ）
  const obsKey = `${src}:${o.id || (await shortHash(`${src}|${minute}|${amount}|${normStore(store)}`))}${o.refund && o.id ? ":refund" : ""}`;
  const dbId = inboxDb(env);
  let refundedOriginal = false;
  if (o.refund && o.id) {
    const orig = await notion(env, `databases/${dbId}/query`, "POST", {
      page_size: 1, filter: { property: IB.keys, rich_text: { contains: `[${src}:${o.id}]` } } });
    if (orig.results.length) {
      const r0 = readRow(orig.results[0]);
      if (r0.amount === amount && r0.state !== "確定") {
        await notion(env, `pages/${r0.id}`, "PATCH", { properties: {
          [IB.state]: sel("対象外"),
          [IB.basis]: rt(`${r0.basis} | 同じ取引番号で全額返金（${amount.toLocaleString()}円）→ 差し引きゼロのため対象外`) } });
        refundedOriginal = true;
      }
    }
  }
  if (!o.refund && o.id) {
    // 返金の通知が先に届いていた場合：この支払いは最初から対象外にする
    const rf = await notion(env, `databases/${dbId}/query`, "POST", {
      page_size: 1, filter: { property: IB.keys, rich_text: { contains: `[${src}:${o.id}:refund]` } } });
    if (rf.results.length) o.preRefunded = true;
  }
  const dup = await notion(env, `databases/${dbId}/query`, "POST", {
    page_size: 1, filter: { property: IB.keys, rich_text: { contains: `[${obsKey}]` } },
  });
  if (dup.results.length) return json({ ok: true, action: "duplicate_ignored", id: dup.results[0].id });

  // ② 同じ取引の別の観測が既にあれば結びつける（確実に1件に決まるときだけ）
  let cands = [];
  if (meta.family) cands = await findCandidates(env, o, meta);
  if (cands.length === 1) {
    const r = await mergeObservation(env, cands[0], o, obsKey, meta);
    return json({ ok: true, action: "merged", id: r.id, state: r.state });
  }

  // ③ 新しい行を作る
  const cls = classifyObs(src, o);
  const hasStore = !!store;
  let state = "AI待ち", by = null, conf = null, category = "", sub = "", basis = raw ? `${meta.from}: ${raw}` : meta.from;
  if (meta.pay) basis = `楽天ペイ: ${basis}`;
  if (cls.kind === "資金移動" && cls.sure) { state = "対象外"; basis = cls.why + (raw ? ` / ${raw}` : ""); }
  else if (cands.length > 1) { state = "重複の疑い"; basis += ` / 同じ金額の候補が${cands.length}件あり、自動で結びつけていません`; }
  else if (src !== "suica_push" && cls.kind !== "資金移動" && cls.kind !== "収入" && (await findLedgerTwin(env, o)).length) {
    const twins = await findLedgerTwin(env, o);
    state = "重複の疑い"; basis += ` / 家計簿に同日(前後1日)・同額の記録あり: ${twins.join("、")}（手入力などで登録済みなら却下）`;
  }
  else if (o.income) {
    // 人からの受け取り：本人の回答「友達が払った分」＝精算で戻ってきたお金。立て替え／返してもらった分で仮登録（未確認）
    category = "立て替え"; sub = "返してもらった分"; by = "ルール"; conf = "中"; state = "未確認";
    basis += " / PayPayで個人から受け取り。友達が先に払った分の精算の戻りとして仮登録（違えば直す）";
  }
  else if (o.refund && refundedOriginal) {
    state = "対象外"; basis += " / 元の支払い（同じ取引番号・同額）が全額返金されたため、差し引きゼロで対象外";
  }
  else if (o.preRefunded) {
    state = "対象外"; basis += " / 返金の通知が既にあり、全額返金済みのため対象外";
  }
  else if (o.refund) {
    basis += " / PayPayの返金（支払いの取り消し・返金分）。同額の元の支払いがあれば、そのカテゴリーで戻し分として扱う（元の支払いと突き合わせて判断）";
  }
  else if (o.send && cls.kind === "支出") {
    // 友達が先に払ってくれた分を自分が送った＝自分の支出（本人の回答）。立て替え（使った額に数えない）にはしない
    category = "交際・エンタメ"; sub = "食事・飲み会"; by = "ルール"; conf = "中"; state = "未確認";
    basis += " / PayPayで個人へ送金（相手側の受け取り完了通知）。友達が先に払った分を自分が払った＝自分の支出として数える（内容が違えば直す）";
  }
  else if (o.ride) {
    category = "交通"; sub = "電車・バス"; by = "ルール"; conf = "高"; state = "未確認";
    basis += " / Suicaの乗車通知。交通費（電車・バス）として自動で記録";
  }
  else if (cls.kind === "支出" && hasStore) {
    const rule = (await getRules(env))[normStore(store)];
    if (rule) { category = rule.cat; sub = rule.sub; by = "ルール"; conf = "高"; state = "未確認"; basis += ` / 過去${rule.n}回、同じカテゴリで確定`; }
  }
  const props = {
    [IB.title]: { title: [{ text: { content: store || PLACEHOLDER } }] },
    [IB.date]: { date: { start: date } },
    [IB.amount]: { number: amount },
    [IB.from]: sel(meta.from),
    [IB.state]: sel(state),
    [IB.kind]: sel(cls.kind),
    [IB.method]: sel(method),
    [IB.acct]: rt(meta.noAcct ? "" : method),
    [IB.keys]: rt(`[${obsKey}]`),
    [IB.basis]: rt(basis),
    [IB.cat]: rt(category),
    [IB.sub]: rt(sub),
    [IB.by]: sel(by),
    [IB.conf]: sel(conf),
    [IB.link]: rt(cands.length > 1 ? cands.map((c) => c.id).join(",") : ""),
  };
  const created = await notion(env, "pages", "POST", { parent: { database_id: dbId }, properties: props });

  // ④ 同時に届いた場合の取りこぼし対策：作った直後にもう一度探し、後から作られた側を先に作られた側へ寄せる
  if (meta.family && cands.length === 0) {
    const me = readRow(created);
    const again = (await findCandidates(env, o, meta, created.id)).filter(
      (c) => c.created < me.created || (c.created === me.created && c.id < me.id));
    if (again.length === 1) {
      const r = await mergeRowInto(env, me, again[0], "同時に届いた同じ取引を結びつけ");
      return json({ ok: true, action: "merged", id: r.id, state: r.state });
    }
    if (again.length > 1) {
      await notion(env, `pages/${created.id}`, "PATCH", { properties: {
        [IB.state]: sel("重複の疑い"), [IB.link]: rt(again.map((c) => c.id).join(",")) } });
      return json({ ok: true, action: "flagged", id: created.id, state: "重複の疑い" });
    }
  }
  if (o.ride && state === "未確認") {
    try {
      const r = await confirmCandidate(env, { id: created.id, memo: store });
      return json({ ok: true, action: "recorded", id: created.id, state: "確定", tx: r.tx });
    } catch (e) { /* 失敗したら確認待ちのまま残す */ }
  }
  return json({ ok: true, action: cands.length > 1 ? "flagged" : "created", id: created.id, state });
}

// 家計簿本体に、同じ金額・前後1日の記録があるか（手入力や別経路で入れ済みの取引を二重に入れない）。店名の一部を返す
async function findLedgerTwin(env, o) {
  try {
    const dateProp = await findDateProp(env, env.DB_TX);
    const titleProp = await getTitleProp(env, env.DB_TX);
    const d = (n) => new Date(Date.parse(o.date + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
    const res = await notion(env, `databases/${env.DB_TX}/query`, "POST", {
      page_size: 5,
      filter: { and: [
        { property: P.amount, number: { equals: o.amount } },
        { property: dateProp, date: { on_or_after: d(-1) } },
        { property: dateProp, date: { on_or_before: d(1) } },
      ] },
    });
    return res.results.map((p) => (p.properties[titleProp]?.title || []).map((t) => t.plain_text).join("") || "(無題)");
  } catch { return []; }   // 突き合わせに失敗しても、取り込み自体は止めない
}

// 同じ取引かもしれない既存の行を探す（family・支払い手段・金額が同じ、日付が近い、同じ取り込み元をまだ持っていない）
async function findCandidates(env, o, meta, excludeId) {
  const lo = new Date(Date.parse(o.date + "T00:00:00Z") - 5 * 86400000).toISOString().slice(0, 10);
  const hi = new Date(Date.parse(o.date + "T00:00:00Z") + 5 * 86400000).toISOString().slice(0, 10);
  const res = await notion(env, `databases/${inboxDb(env)}/query`, "POST", {
    page_size: 50,
    filter: { and: [
      { property: IB.amount, number: { equals: o.amount } },
      { property: IB.method, select: { equals: meta.method } },
      { property: IB.date, date: { on_or_after: lo } },
      { property: IB.date, date: { on_or_before: hi } },
      { or: [...OPEN_STATES, "対象外"].map((s) => ({ property: IB.state, select: { equals: s } })) },   // 対象外（チャージ等）も含める：あとから届いた速報が別行にならないように
    ] },
  });
  const rows = res.results.filter((p) => p.id !== excludeId).map(readRow);
  return rows.filter((r) => {
    if (r.srcs.includes(o.src)) return false;                                    // 同じ取り込み元からは1件だけ
    if (!r.srcs.length || !r.srcs.every((s) => SOURCES[s]?.family === meta.family)) return false;
    const hasStmt = meta.stage === 1 || r.srcs.some((s) => SOURCES[s]?.stage === 1);
    return dayDiff(r.date, o.date) <= (hasStmt ? 5 : 1);                         // 明細は数日ずれる／速報どうしは1日以内
  });
}

// 観測を既存の行に追記する（金額・日付は上書きしない）
async function mergeObservation(env, row, o, obsKey, meta) {
  const props = { [IB.keys]: rt(`${row.keys.map((k) => `[${k}]`).join("")}[${obsKey}]`) };
  let state = row.state;
  const note = `${meta.from}${meta.pay ? "(楽天ペイ)" : ""}: ${o.raw || "追記"}`;
  props[IB.basis] = rt(`${row.basis} | ${note}`);
  const gotStore = o.store && (!row.store || row.store === PLACEHOLDER);
  if (gotStore) {
    props[IB.title] = { title: [{ text: { content: o.store } }] };
    if (row.state !== "確定" && row.by !== "人") {
      // 店名が分かったので、カテゴリは付け直す。確実なルールがあればそれ、なければAI待ち
      const rule = row.kind === "支出" ? (await getRules(env))[normStore(o.store)] : null;
      if (rule) Object.assign(props, { [IB.cat]: rt(rule.cat), [IB.sub]: rt(rule.sub), [IB.by]: sel("ルール"), [IB.conf]: sel("高"), [IB.state]: sel("未確認") });
      else Object.assign(props, { [IB.cat]: rt(""), [IB.sub]: rt(""), [IB.by]: sel(null), [IB.conf]: sel(null), [IB.state]: sel("AI待ち") });
      state = rule ? "未確認" : "AI待ち";
    }
    if (INVEST_RE.test(o.store) && row.kind === "支出") props[IB.kind] = sel("投資");
    if (CHARGE_RE.test(o.store) && row.kind === "支出" && row.state !== "確定" && row.by !== "人") {
      // 速報には店名がない。確定版で「楽天ペイ残高 チャージ」と分かったら、支出から外す
      Object.assign(props, { [IB.kind]: sel("資金移動"), [IB.state]: sel("対象外"), [IB.cat]: rt(""), [IB.sub]: rt(""), [IB.by]: sel(null), [IB.conf]: sel(null) });
      props[IB.basis] = rt(`${row.basis} | ${note} → 楽天ペイ残高へのチャージなので対象外`);
      state = "対象外";
    }
  }
  if (row.state === "確定") props[IB.basis] = rt(`${row.basis} | 確定後に届いた: ${note}${o.store ? "（店名: " + o.store + "）" : ""}`);
  await notion(env, `pages/${row.id}`, "PATCH", { properties: props });
  return { id: row.id, state };
}

// 行を別の行へ統合する（消さずに「統合済み」にして残す）
async function mergeRowInto(env, me, target, why) {
  const keys = [...new Set([...target.keys, ...me.keys])];
  const props = { [IB.keys]: rt(keys.map((k) => `[${k}]`).join("")), [IB.basis]: rt(`${target.basis} | ${why}`) };
  if (me.store && me.store !== PLACEHOLDER && (!target.store || target.store === PLACEHOLDER)) {
    props[IB.title] = { title: [{ text: { content: me.store } }] };
    if (target.state !== "確定" && target.by !== "人") {
      Object.assign(props, { [IB.cat]: rt(""), [IB.sub]: rt(""), [IB.by]: sel(null), [IB.conf]: sel(null), [IB.state]: sel("AI待ち") });
    }
  }
  await notion(env, `pages/${target.id}`, "PATCH", { properties: props });
  await notion(env, `pages/${me.id}`, "PATCH", { properties: { [IB.state]: sel("統合済み"), [IB.link]: rt(target.id) } });
  return { id: target.id, state: target.state };
}

// ---------- アプリ用（家計簿の合言葉と同じ認証） ----------
async function inboxApp(request, env, url) {
  const dbId = inboxDb(env);
  const path = url.pathname;
  const post = request.method === "POST";
  if (path === "/inbox/pending" && request.method === "GET") {
    const res = await queryAll(env, dbId, { or: ["AI待ち", "未確認", "重複の疑い"].map((s) => ({ property: IB.state, select: { equals: s } })) });
    const items = res.map(readRow).sort((a, b) => (a.date < b.date ? 1 : -1));
    const byId = Object.fromEntries(items.map((r) => [r.id, r]));
    for (const r of items) {
      r.candidates = r.state === "重複の疑い" && r.link
        ? r.link.split(",").map((id) => byId[id] || { id, store: "(別の状態の行)", date: "", amount: r.amount }).map((c) => ({ id: c.id, store: c.store, date: c.date, state: c.state || "", basis: c.basis || "" }))
        : [];
    }
    return json({ ok: true, items });
  }
  if (!post) return json({ ok: false, error: "not found" }, 404);
  const input = await request.json();
  if (path === "/inbox/import") {   // AIの個別取り込み用：鍵つき窓口と同じ処理（重複防止つき）。1回8件まで（Notionの呼び出し回数の上限のため）
    const list = Array.isArray(input.items) ? input.items : [];
    if (!list.length || list.length > 8) return json({ ok: false, error: "items は1〜8件で送ってください" }, 400);
    const results = [];
    for (const it of list) {
      try { results.push(await (await inboxIngest(env, it)).json()); }
      catch (e) { results.push({ ok: false, error: String(e.message || e) }); }
    }
    return json({ ok: true, results });
  }
  if (!input.id) return json({ ok: false, error: "id が必要です" }, 400);

  if (path === "/inbox/reject") {
    await notion(env, `pages/${input.id}`, "PATCH", { properties: { [IB.state]: sel("却下") } });
    return json({ ok: true });
  }
  if (path === "/inbox/resolve") {
    const me = readRow(await notion(env, `pages/${input.id}`));
    if (input.action === "merge" && input.target) {
      const target = readRow(await notion(env, `pages/${input.target}`));
      if (target.amount !== me.amount) return json({ ok: false, error: "金額が違う行には統合できません" }, 400);
      const r = await mergeRowInto(env, me, target, "人の判断で同じ取引として統合");
      return json({ ok: true, target: r.id });
    }
    if (input.action === "separate") {
      const hasCat = !!me.category;
      await notion(env, `pages/${me.id}`, "PATCH", { properties: { [IB.state]: sel(hasCat ? "未確認" : "AI待ち"), [IB.link]: rt("") } });
      return json({ ok: true });
    }
    return json({ ok: false, error: "action は merge か separate" }, 400);
  }
  if (path === "/inbox/confirm") return json(await confirmCandidate(env, input));
  if (path === "/inbox/relabel-ai") {   // AIがまとめて確定した分が「人の判断」として学習されないよう、判定元をAIに付け直す（1回25件まで）
    const since = String(input.since || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) return json({ ok: false, error: "since（YYYY-MM-DD）が必要です" }, 400);
    const res = await notion(env, `databases/${dbId}/query`, "POST", { page_size: 25, filter: { and: [
      { property: IB.state, select: { equals: "確定" } },
      { property: IB.by, select: { equals: "人" } },
      { timestamp: "created_time", created_time: { on_or_after: since } },
    ] } });
    for (const p of res.results) await notion(env, `pages/${p.id}`, "PATCH", { properties: { [IB.by]: sel("AI") } });
    return json({ ok: true, relabeled: res.results.length, more: res.has_more });
  }
  if (path === "/inbox/confirm-rules") {   // ルール一致・確信度「高」の支出を、まとめて確定
    const rows = (await queryAll(env, dbId, { and: [
      { property: IB.state, select: { equals: "未確認" } },
      { property: IB.by, select: { equals: "ルール" } },
      { property: IB.kind, select: { equals: "支出" } },
    ] })).map(readRow).slice(0, 20);
    const done = [], failed = [];
    for (const r of rows) {
      try { await confirmCandidate(env, { id: r.id }); done.push(r.id); } catch (e) { failed.push({ id: r.id, error: String(e.message || e) }); }
    }
    return json({ ok: true, done: done.length, failed });
  }
  return json({ ok: false, error: "not found" }, 404);
}

// 人が確定したときだけ、主台帳（家計簿DB）に1件登録する。二重登録しないよう、先に行を「確定」にしてから登録する
async function confirmCandidate(env, input) {
  const row = readRow(await notion(env, `pages/${input.id}`));
  if (row.state === "確定") return { ok: true, already: true, tx: row.tx };
  if (!["未確認", "AI待ち", "重複の疑い"].includes(row.state)) throw new Error(`この行は確定できません（状態: ${row.state}）`);
  if (row.kind === "資金移動") throw new Error("資金移動は支出に入れません");
  const f = {
    date: input.date || row.date,
    amount: input.amount ?? row.amount,
    category: input.category || row.category,
    subcategory: input.subcategory ?? row.subcategory,
    memo: input.memo || (row.store !== PLACEHOLDER ? row.store : ""),
    account: input.account || row.account,
  };
  if (!f.date || !f.amount || !f.category) throw new Error("日付・金額・カテゴリーが必要です");
  // 入ってきたお金（受け取り・収入）は、口座を「入金」側に入れる（立て替えの戻りなど、カテゴリが収入でなくても）
  if (row.kind === "収入" && f.account) { f.accountIn = f.account; f.account = undefined; }
  const lock = { [IB.state]: sel("確定"), [IB.tx]: { url: null } };
  await notion(env, `pages/${row.id}`, "PATCH", { properties: lock });
  try {
    const r = await addTransaction(env, f);
    const txUrl = `https://www.notion.so/${String(r.id).replace(/-/g, "")}`;
    await notion(env, `pages/${row.id}`, "PATCH", { properties: {
      [IB.tx]: { url: txUrl }, [IB.cat]: rt(f.category), [IB.sub]: rt(f.subcategory || ""),
      [IB.by]: sel(input.by === "AI" ? "AI" : (input.category && input.category !== row.category ? "人" : (row.by || "人"))),   // AIが入れるときは by:"AI"（人の判断として学習されないように）
    } });
    ruleCache.ts = 0;   // 今回の確定をすぐ「覚える」ために、ルール表を作り直させる
    return { ok: true, tx: txUrl };
  } catch (e) {
    await notion(env, `pages/${row.id}`, "PATCH", { properties: { [IB.state]: sel(row.state) } });   // 失敗したら元の状態に戻す
    throw e;
  }
}

// ============================================================
//  プッシュ通知（クレカの引き落とし前）
//  ・鍵は NOTION_TOKEN から作るので、Secret の追加は不要
//  ・本文なしのプッシュを送り、端末の sw.js が /push/message で文面を取りにくる
//  ・毎日の実行は Cloudflare の Cron Trigger「0 0 * * *」（日本時間9時）
// ============================================================
const PUSH_HOSTS = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
const PUSH_KEY = "pushsubs";
const PUSH_DAYS = [3, 1];   // 引き落としの何日前に送るか
// cards.js と同じ締め日・支払日（close: 0＝月末）
const PUSH_CARDS = [
  { re: /楽天カード/,    close: 0,  lag: 1, pay: 27, shift: true,  early: /楽天(市場|ペイ|トラベル)/ },
  { re: /JQ|エポス/,     close: 27, lag: 1, pay: 27, shift: true },
  { re: /三井住友カード/, close: 0, lag: 1, pay: 26, shift: true },
  { re: /メルカード/,    close: 0,  lag: 1, pay: 26, shift: false },
  { re: /ビック|ビュー/, close: 0,  lag: 2, pay: 4,  shift: true },
];

const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const big32 = (n) => Uint8Array.from(n.toString(16).padStart(64, "0").match(/../g), (h) => parseInt(h, 16));

// P-256 の公開鍵（秘密の数 × 基準点）
function p256Public(d) {
  const p = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
  const mod = (a) => ((a % p) + p) % p;
  const inv = (a) => { let r = 1n, b = mod(a), e = p - 2n; while (e) { if (e & 1n) r = (r * b) % p; b = (b * b) % p; e >>= 1n; } return r; };
  const add = (P, Q) => {
    if (!P) return Q;
    if (!Q) return P;
    if (P[0] === Q[0] && mod(P[1] + Q[1]) === 0n) return null;
    const l = P[0] === Q[0] ? mod((3n * P[0] * P[0] - 3n) * inv(2n * P[1])) : mod((Q[1] - P[1]) * inv(Q[0] - P[0]));
    const x = mod(l * l - P[0] - Q[0]);
    return [x, mod(l * (P[0] - x) - P[1])];
  };
  let G = [0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n, 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n], R = null;
  for (let k = d; k; k >>= 1n) { if (k & 1n) R = add(R, G); G = add(G, G); }
  return R;
}
async function vapidKeys(env) {
  const enc = new TextEncoder();
  const hk = await crypto.subtle.importKey("raw", enc.encode(env.NOTION_TOKEN), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const raw = new Uint8Array(await crypto.subtle.sign("HMAC", hk, enc.encode("kurashilog-vapid-v1")));
  const n = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
  const d = (BigInt("0x" + [...raw].map((x) => x.toString(16).padStart(2, "0")).join("")) % (n - 1n)) + 1n;
  const [x, y] = p256Public(d);
  const jwk = { kty: "EC", crv: "P-256", d: b64u(big32(d)), x: b64u(big32(x)), y: b64u(big32(y)) };
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  return { key, publicKey: b64u([4, ...big32(x), ...big32(y)]) };
}
async function sendPush(env, endpoint) {
  const { key, publicKey } = await vapidKeys(env);
  const part = (o) => b64u(new TextEncoder().encode(JSON.stringify(o)));
  const head = part({ typ: "JWT", alg: "ES256" }) + "." + part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 43200, sub: "https://satonetaniguchi.github.io/money/" });
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(head));
  return fetch(endpoint, { method: "POST", headers: { Authorization: `vapid t=${head}.${b64u(sig)}, k=${publicKey}`, TTL: "86400", Urgency: "high" } });
}

// 端末の一覧と支払い済みの記録は、今ある /prefs（Notion）をそのまま使う
async function pushPrefs(env, key, value) {
  const url = new URL("https://internal/prefs");
  const req = key === undefined ? new Request(url)
    : new Request(url, { method: "POST", body: JSON.stringify({ key, value }) });
  const d = await (await diaryFetch(req, env, url)).json();
  if (d.error) throw new Error(d.error);
  return d.prefs || {};
}

// 引き落としが近く、「支払い済み」が未記録のカード
async function pushDue(env, days) {
  const day = 86400000, ymd = (t) => new Date(t).toISOString().slice(0, 10);
  const today = Date.parse(ymd(Date.now() + 9 * 3600000));   // 日本の今日
  const accs = await getAccounts(env);
  const due = [];
  for (const name of Object.keys(accs.byName)) {
    const c = PUSH_CARDS.find((c) => c.re.test(name));
    if (!c || accs.byName[name].type !== "カード系列") continue;
    for (let i = -1; i < 3; i++) {
      const base = new Date(today), y = base.getUTCFullYear(), m = base.getUTCMonth() + 1 + i;   // m は支払月（1始まり）
      let pay = Date.UTC(y, m - 1, c.pay);
      while (c.shift && kjIsOff(new Date(pay).getUTCFullYear(), new Date(pay).getUTCMonth() + 1, new Date(pay).getUTCDate())) pay += day;
      if (pay < today) continue;
      const left = Math.round((pay - today) / day);
      if (days(left)) {
        const closeOf = (k, d) => (d ? Date.UTC(y, m - 1 - k, d) : Date.UTC(y, m - k, 0));
        due.push({
          name, id: accs.byName[name].id, c, left, pay: ymd(pay), payMonth: ymd(Date.UTC(y, m - 1, 1)).slice(0, 7),
          start: ymd(closeOf(c.lag + 1, c.close) + day), end: ymd(closeOf(c.lag, c.close)),
          earlyStart: c.early ? ymd(closeOf(c.lag + 1, 25) + day) : "", earlyEnd: c.early ? ymd(closeOf(c.lag, 25)) : "",
        });
      }
      break;
    }
  }
  if (!due.length) return [];
  const prefs = await pushPrefs(env);
  const open = due.filter((r) => !(prefs["cardbill:" + r.payMonth] || {})[r.name]);
  if (!open.length) return [];
  const [dateProp, titleProp] = await Promise.all([findDateProp(env, env.DB_TX), getTitleProp(env, env.DB_TX)]);
  const from = open.map((r) => r.earlyStart || r.start).sort()[0], to = open.map((r) => r.end).sort().pop();
  const txs = await queryAll(env, env.DB_TX, { and: [
    { property: dateProp, date: { on_or_after: from } },
    { property: dateProp, date: { before: ymd(Date.parse(to) + day) } },
  ] });
  for (const r of open) {
    r.total = 0;
    for (const t of txs) {
      const out = t.properties[P.accOut]?.relation?.[0]?.id, into = t.properties[P.accIn]?.relation?.[0]?.id;
      const sign = out === r.id ? 1 : !out && into === r.id ? -1 : 0;
      if (!sign) continue;
      const d = String(t.properties[dateProp]?.date?.start || "").slice(0, 10);
      const early = r.c.early && r.c.early.test(t.properties[titleProp]?.title?.[0]?.plain_text || "");
      if (d >= (early ? r.earlyStart : r.start) && d <= (early ? r.earlyEnd : r.end)) r.total += sign * (t.properties[P.amount]?.number || 0);
    }
  }
  return open.filter((r) => r.total > 0).sort((a, b) => a.left - b.left);
}
function pushText(rows) {
  if (!rows.length) return { title: "くらしログ", body: "通知は届いています" };
  const md = (s) => Number(s.slice(5, 7)) + "/" + Number(s.slice(8, 10));
  return {
    title: "クレカの引き落としが近いです",
    body: rows.map((r) => `${r.name} ${md(r.pay)}${r.left === 0 ? "(今日)" : "(あと" + r.left + "日)"} ¥${r.total.toLocaleString("ja-JP")}`).join("\n"),
  };
}

// 直近10分に届いた明細（届いた瞬間の通知の文面）
async function pushNewRows(env) {
  const res = await notion(env, `databases/${inboxDb(env)}/query`, "POST", {
    filter: { timestamp: "created_time", created_time: { on_or_after: new Date(Date.now() - 10 * 60000).toISOString() } },
    sorts: [{ timestamp: "created_time", direction: "descending" }], page_size: 10,
  });
  return (res.results || []).map(readRow).filter((r) => !["対象外", "統合済み", "却下"].includes(r.state));
}
function pushRowText(rows) {
  return {
    title: rows.length > 1 ? `明細が${rows.length}件届きました` : "明細が届きました",
    body: rows.slice(0, 4).map((r) => `${r.store || "(店名なし)"} ${r.amount == null ? "金額不明" : "¥" + r.amount.toLocaleString("ja-JP")}${r.state === "確定" ? "（記録済み）" : "（確認待ち）"}`).join("\n"),
    tag: "tx", url: rows.every((r) => r.state === "確定") ? "home.html#money" : "home.html#inbox",
  };
}
// 登録した全端末に送る。使えなくなった端末は一覧から外す
async function pushAll(env) {
  const subs = (await pushPrefs(env))[PUSH_KEY] || [];
  const gone = [];
  for (const s of subs) {
    const r = await sendPush(env, s);
    if (r.status === 404 || r.status === 410) gone.push(s);
  }
  if (gone.length) await pushPrefs(env, PUSH_KEY, subs.filter((s) => !gone.includes(s)));
}

// /push/message は、登録済みの端末（endpoint を知っている本人）だけに返す
async function pushMessage(request, env) {
  const { endpoint } = await request.json();
  const subs = (await pushPrefs(env))[PUSH_KEY] || [];
  if (!subs.includes(endpoint)) return json({ ok: false, error: "not registered" }, 403);
  const rows = await pushNewRows(env);
  return json({ ok: true, ...(rows.length ? pushRowText(rows) : pushText(await pushDue(env, (n) => n <= 3))) });
}
async function pushApp(request, env, url) {
  if (url.pathname === "/push/key" && request.method === "GET") return json({ ok: true, publicKey: (await vapidKeys(env)).publicKey });
  if (request.method !== "POST") return json({ ok: false, error: "not found" }, 404);
  const { endpoint } = await request.json();
  let u = null;
  try { u = new URL(endpoint); } catch (e) { /* 下で弾く */ }
  if (!u || u.protocol !== "https:" || !PUSH_HOSTS.test(u.hostname)) return json({ ok: false, error: "endpoint が不正です" }, 400);
  if (url.pathname === "/push/subscribe") {
    const subs = (await pushPrefs(env))[PUSH_KEY] || [];
    if (!subs.includes(endpoint)) await pushPrefs(env, PUSH_KEY, [...subs, endpoint].slice(-5));
    return json({ ok: true });
  }
  if (url.pathname === "/push/test") {
    const r = await sendPush(env, endpoint);
    return json({ ok: r.ok, error: r.ok ? undefined : "push " + r.status });
  }
  return json({ ok: false, error: "not found" }, 404);
}
async function pushCron(env) {
  if (!((await pushPrefs(env))[PUSH_KEY] || []).length) return;
  if ((await pushDue(env, (n) => PUSH_DAYS.includes(n))).length) await pushAll(env);
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(pushCron(env));
  },
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    const url = new URL(request.url);
    try {
      // 取り込み窓口は、書き込み専用の鍵（INBOX_KEY）で守る。家計簿の合言葉とは別
      if (url.pathname === "/inbox" && request.method === "POST") return await inboxPush(request, env, ctx);
      if (url.pathname === "/push/message" && request.method === "POST") return await pushMessage(request, env);
      if (!(await authOk(request, env))) return json({ ok: false, error: "unauthorized" }, 401);
      if (url.pathname.startsWith("/push/")) return await pushApp(request, env, url);
      if (url.pathname.startsWith("/inbox/")) return await inboxApp(request, env, url);
      if (DIARY_ROUTE.test(url.pathname)) return await diaryFetch(request, env, url, ctx);
      if (url.pathname === "/options" && request.method === "GET") {
        return json(await getOptions(env));
      }
      if (url.pathname === "/balances" && request.method === "GET") {
        return json(await getBalances(env));
      }
      if (url.pathname === "/summary" && request.method === "GET") {
        const month = url.searchParams.get("month");
        if (!month) return json({ ok: false, error: "month が必要です (例 2026-06)" }, 400);
        return json(await getSummary(env, month));
      }
      if (url.pathname === "/search" && request.method === "GET") {
        return json(await searchTransactions(env, url.searchParams.get("q")));
      }
      if (url.pathname === "/add" && request.method === "POST") {
        const input = await request.json();
        return json(await addTransaction(env, input));
      }
      if (url.pathname === "/delete" && request.method === "POST") {
        const input = await request.json();
        return json(await deleteTransaction(env, input.id));
      }
      if (url.pathname === "/category-budget" && request.method === "POST") return json(await setCategoryBudget(env, await request.json()));
      if (url.pathname === "/pots" && request.method === "GET") return json(await getPots(env));
      if (url.pathname === "/pots/save" && request.method === "POST") return json(await savePot(env, await request.json()));
      if (url.pathname === "/pots/delete" && request.method === "POST") return json(await deletePot(env, (await request.json()).id));
      if (url.pathname === "/trend" && request.method === "GET") {
        return json(await getTrend(env, url.searchParams.get("from"), url.searchParams.get("to")));
      }
      if (url.pathname === "/recategorize" && request.method === "POST") {
        return json(await recategorizeTransaction(env, await request.json()));
      }
      if (url.pathname === "/update" && request.method === "POST") {
        const input = await request.json();
        return json(await updateTransaction(env, input));
      }
      if (url.pathname === "/parse" && request.method === "POST") {
        const input = await request.json();
        return json(await parseStatement(env, input));
      }
      if (url.pathname === "/bills" && request.method === "GET") {
        return json(await getBills(env));
      }
      if (url.pathname === "/bill/add" && request.method === "POST") {
        const input = await request.json();
        return json(await addBill(env, input));
      }
      if (url.pathname === "/bill/update" && request.method === "POST") {
        const input = await request.json();
        return json(await updateBill(env, input));
      }
      if (url.pathname === "/bill/delete" && request.method === "POST") {
        const input = await request.json();
        return json(await deleteBill(env, input.id));
      }
      if (url.pathname === "/account/day" && request.method === "POST") {
        const input = await request.json();
        return json(await updateAccountDay(env, input));
      }
      if (url.pathname === "/importlog" && request.method === "GET") {
        return json(await getIlog(env));
      }
      if (url.pathname === "/importlog/add" && request.method === "POST") {
        const input = await request.json();
        return json(await addIlog(env, input));
      }
      if (url.pathname === "/importlog/update" && request.method === "POST") {
        const input = await request.json();
        return json(await updateIlog(env, input));
      }
      if (url.pathname === "/importlog/delete" && request.method === "POST") {
        const input = await request.json();
        return json(await deleteIlog(env, input.id));
      }
      return json({ ok: false, error: "not found" }, 404);
    } catch (e) {
      return json({ ok: false, error: String(e.message || e) }, 500);
    }
  },
};
