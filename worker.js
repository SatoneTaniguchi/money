// ============================================================
//  Notion 家計簿 Worker  （Cloudflare Workers）
//  Cloudflare 上の Worker「dry-shadow-b5c5」のコードを GitHub に保存したもの。
//  必要な環境変数：NOTION_TOKEN / DB_TX / DB_MONTH / DB_CATEGORY / DB_ACCOUNT / DEFAULT_BUDGET
//  ★追加：DB_BILLS（固定費・サブスクDBのID）/ GEMINI_API_KEY（スクショ解析）
//  ★追加：DB_IMPORTLOG（取込記録DBのID）
//  ★統合：日記・つぶやきもこの Worker で受ける。Secret：NOTION_TWEET_KEY / NOTION_DIARY_KEY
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
  "食費":      ["スーパー","外食","カフェ"],
  "交際費":    ["友人との食事","プレゼント","交際イベント"],
  "日用雑貨":  ["消耗品","生活雑貨","日用ケア用品"],
  "美容品":    ["メイク","スキンケア・ヘアケア","美容ツール"],
  "美容施術":  ["クリニック","美容院・サロン"],
  "衣服":      ["服","靴・バッグ","ファッション小物"],
  "エンタメ":  ["ゲーム・趣味","チケット・映画","エンタメ本"],
  "サブスク":  ["エンタメサブスク","ツール・アプリサブスク"],
  "教育・教養": ["教養本・書籍","勉強・レッスン"],
  "交通":      ["電車・バス","タクシー","クルマ"],
  "医療・保険": ["病院・歯医者","医療の薬","保険"],
  "固定費":    ["家賃","電気代","ガス代","水道費","通信費"],
  "税金":      ["税金"],
  "特別費":    ["旅行・帰省","家電・家具"],
  "立て替え":  ["会社への立替","友人への立替"],
};
const SUB_PARENT = {};
for (const [p, subs] of Object.entries(SUBCATS)) for (const s of subs) SUB_PARENT[s] = p;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-App-Key",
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
  const res = await fetch(`https://api.notion.com/v1/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.NOTION_TOKEN}`,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Notion(${res.status}): ${data.message || "error"}`);
  return data;
}

async function getTitleProp(env, dbId) {
  const db = await notion(env, `databases/${dbId}`);
  for (const [name, prop] of Object.entries(db.properties)) {
    if (prop.type === "title") return name;
  }
  throw new Error("title property not found in " + dbId);
}

// 表記ゆれ（全角/半角カッコ・空白）を吸収
function normName(s) {
  return (s || "").replace(/（/g, "(").replace(/）/g, ")").replace(/\s/g, "");
}

// 「(A)日付」を名前で狙い撃ち。"最終更新日時"のような last_edited_time / created_time は除外
async function findDateProp(env, dbId) {
  const db = await notion(env, `databases/${dbId}`);
  const target = normName(P.date);
  // ① 名前が (A)日付 に一致する、本物のDate列を最優先
  for (const [name, prop] of Object.entries(db.properties)) {
    if (prop.type === "date" && normName(name) === target) return name;
  }
  // ② それ以外で、編集日時/作成日時を除いた最初のDate列
  for (const [name, prop] of Object.entries(db.properties)) {
    if (prop.type === "date") return name;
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
    const entry = { id: p.id, name, kind };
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

// 日付(YYYY-MM-DD)が属する「会計月」を返す。26日以降は翌月扱い。
function fiscalMonthOf(dateStr) {
  const [y, m, d] = dateStr.slice(0, 10).split("-").map(Number);
  let fy = y, fm = m;
  if (d >= 26) { fm += 1; if (fm > 12) { fm = 1; fy += 1; } }
  return `${fy}-${String(fm).padStart(2, "0")}`;
}

// 会計月(YYYY-MM)の範囲。前月26日0:00 〜 当月26日0:00（日本時間)の手前
function fiscalRange(monthStr) {
  const [y, m] = monthStr.split("-").map(Number);
  let sy = y, sm = m - 1;
  if (sm < 1) { sm = 12; sy -= 1; }
  const start = `${sy}-${String(sm).padStart(2, "0")}-26T00:00:00.000+09:00`;
  const end   = `${y}-${String(m).padStart(2, "0")}-26T00:00:00.000+09:00`;
  return { start, end };
}

// 月ページを「探す」。無ければエラー（自動作成しない）
async function ensureMonthPage(env, monthStr) {
  const titleProp = await getTitleProp(env, env.DB_MONTH);
  const found = await queryAll(env, env.DB_MONTH, {
    property: titleProp,
    title: { equals: monthStr },
  });
  if (found.length > 0) return found[0].id;
  throw new Error(`月ページ「${monthStr}」がNotionにありません。先にNotionでこの月のページを作成してください。`);
}

// 金額が「指定あり（0を含む）」かを判定。NMD（ノーマネーデー）は0円で登録できるようにする
function amountProvided(v) {
  return !(v == null || v === "");
}

async function addTransaction(env, input) {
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
  const cats = await getCategories(env);
  const accs = await getAccounts(env);
  const dateProp = await findDateProp(env, env.DB_TX);
  const txTitleProp = await getTitleProp(env, env.DB_TX);
  const { start, end } = fiscalRange(monthStr);

  const txs = await queryAll(env, env.DB_TX, {
    and: [
      { property: dateProp, date: { on_or_after: start } },
      { property: dateProp, date: { before: end } },
    ],
  });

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

  const monthTitle = await getTitleProp(env, env.DB_MONTH);
  const monthPages = await queryAll(env, env.DB_MONTH, {
    property: monthTitle, title: { equals: monthStr },
  });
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

async function getOptions(env) {
  const cats = await getCategories(env);
  const accs = await getAccounts(env);
  return {
    ok: true,
    categories: Object.values(cats.byName).map((c) => ({ name: c.name, kind: c.kind })),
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
1. QOO10の購入/決済は原則「美容品/スキンケア・ヘアケア」。ZOZOTOWNは原則「衣服/服」。
2. 商品名が分かる(レシート/EC)なら品名で厳密に。店名と金額だけ(銀行/電子Pay)なら店名で推測する。
3. スーパー(ライフ/サミット/イオン等)・ディスカウントは「食費/スーパー」。コンビニ(セブン/ファミマ/ローソン)は原則「食費/外食」。ただし詳細レシートで日用品のみなら「日用雑貨/消耗品」。
4. カフェ(スタバ/ドトール等)や飲食店で単独額(目安3,000円以下)は「食費/外食」か「食費/カフェ」。明らかに居酒屋や高額で複数人分(目安5,000円超)のみ「交際費/友人との食事」。
5. ドラッグストア(マツキヨ/ウエルシア/スギ薬局等)は原則「日用雑貨/消耗品」。詳細に化粧水・美容液・ファンデ等の美容用途があればその行のみ「美容品/スキンケア・ヘアケア」か「美容品/メイク」に分割。調剤薬局や処方箋は「医療・保険/医療の薬」。
6. モバイルSuica/PASMOチャージや鉄道会社名義は「交通/電車・バス」。GO/タクシーは「交通/タクシー」。
7. Apple/Amazon Prime/Netflix等の定期決済は「サブスク/エンタメサブスク」か「サブスク/ツール・アプリサブスク」。電気・ガス・水道・通信・家賃の引き落としは「固定費」の各サブ。
8. 店名も品名も特定不能(例: AMAZON.CO.JP 等)は一旦「日用雑貨/生活雑貨」とする。
9. 楽天カードの明細で利用先が「楽天SP」「楽天ＳＰ」「RakutenSP」等の場合は、楽天ペイ経由の支払い。name は「楽天ペイ」とする（他に具体的な店舗名が読み取れればその後ろに併記。例：楽天ペイ ○○）。カテゴリは店名・品名から判断できなければ空のままにする（後でユーザーが選ぶ）。

【仕訳・分類ルール】
1. 店名や品名から用途が推測できる場合は、漏れなくその情報を考慮して分類してください。
2. 「〇〇への送金」「〇〇さんへ」「送金」といった送金系のデータは、一律「交際費」カテゴリ・サブカテゴリ「友人との食事」として処理してください。${extraHint}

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
    let sub = r.subcategory || "";
    let catName = r.category || "";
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

const DIARY_ROUTE = /^\/(tweet|tweets|upload|diaries|diary(\/[a-f0-9\-]+)?)$/;

function cors(body, status = 200, extra = {}) {
  return new Response(body, {
    status,
    headers: { ...CORS, "Content-Type": "application/json", ...extra },
  });
}

async function diaryFetch(request, env, url) {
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
              type: "file",
              name: "photo.jpg",
              file: { url: `https://file.notion.so/f/${fileId}` },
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

        const filter = startDate
          ? { property: "(A) Date", date: { on_or_after: startDate } }
          : undefined;

        const body = {
          sorts: [{ property: "(A) Date", direction: "descending" }],
          page_size: 100,
        };
        if (filter) body.filter = filter;

        const res = await notionPost(
          `https://api.notion.com/v1/databases/${NOTION_DIARY_DB}/query`,
          NOTION_DIARY_KEY,
          body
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

        if (comfort      !== undefined) properties["快適度"]        = { number: Number(comfort) };
        if (energy       !== undefined) properties["エネルギー度"]   = { number: Number(energy) };
        if (nextAction)                 properties["Next Action"]    = { rich_text: [{ text: { content: nextAction } }] };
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
              type: "file",
              name: "photo.jpg",
              file: { url: `https://file.notion.so/f/${fileId}` },
            }],
          };
        }

        const pageBody = { parent: { database_id: NOTION_DIARY_DB }, properties };

        if (body) {
          pageBody.children = [{
            object: "block",
            type: "paragraph",
            paragraph: {
              rich_text: [{ type: "text", text: { content: body } }],
            },
          }];
        }

        const res = await notionPost(
          "https://api.notion.com/v1/pages",
          NOTION_DIARY_KEY,
          pageBody
        );
        return cors(JSON.stringify(res));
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

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    const url = new URL(request.url);
    try {
      if (!(await authOk(request, env))) return json({ ok: false, error: "unauthorized" }, 401);
      if (DIARY_ROUTE.test(url.pathname)) return await diaryFetch(request, env, url);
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
      if (url.pathname === "/add" && request.method === "POST") {
        const input = await request.json();
        return json(await addTransaction(env, input));
      }
      if (url.pathname === "/delete" && request.method === "POST") {
        const input = await request.json();
        return json(await deleteTransaction(env, input.id));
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
