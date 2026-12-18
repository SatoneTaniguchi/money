/**
 * LIFELOG — Cloudflare Workers Proxy
 * ====================================
 * Cloudflare 上の Worker「divine-voice-245a」のコードを GitHub に保存したもの。
 * 秘密の値（Notion のキー）は Cloudflare の Secret に置く：
 *   NOTION_TWEET_KEY / NOTION_DIARY_KEY
 *
 * つぶやきDB ID : 37161552809a80b2a185c70c30b1ba96
 * LIFELOG_d ID  : ff6f6ff756f745e6987ab6b5baf52335
 *
 * 【変更履歴】
 * 2026-12-18: GitHub の LIFELOG リポジトリから money リポジトリへ移動。合言葉認証（APP_PASSCODE）を追加
 * 2026-06-01: DELETE /diary/:id を追加
 *   - Notion の PATCH /pages/:id で archived: true にすることで削除（ゴミ箱送り）
 *   - CORS の Allow-Methods に DELETE を追加
 */

const NOTION_TWEET_DB  = "37161552809a80b2a185c70c30b1ba96";
const NOTION_DIARY_DB  = "ff6f6ff756f745e6987ab6b5baf52335";

// ─── CORS ─────────────────────────────────────────────────────────────────────
const CORS = {
  "Access-Control-Allow-Origin":  "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-App-Key",
};

function cors(body, status = 200, extra = {}) {
  return new Response(body, {
    status,
    headers: { ...CORS, "Content-Type": "application/json", ...extra },
  });
}

function optionsRes() {
  return new Response(null, { status: 204, headers: CORS });
}

// ─── 合言葉による認証（任意）──────────────────────────
// Cloudflare の Secret に APP_PASSCODE を登録すると、すべてのリクエストに合言葉（X-App-Key ヘッダー）が必要になる。
// 未登録のあいだは今までどおり動く（先にコードだけ更新しても壊れない）。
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
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────
export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return optionsRes();
    if (!(await authOk(request, env))) return cors(JSON.stringify({ ok: false, error: "unauthorized" }), 401);

    const NOTION_TWEET_KEY = env.NOTION_TWEET_KEY;
    const NOTION_DIARY_KEY = env.NOTION_DIARY_KEY;

    const url  = new URL(request.url);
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
  },
};

// ─── helpers ──────────────────────────────────────────────────────────────────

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
