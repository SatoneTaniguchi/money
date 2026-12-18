# Notion家計簿 Worker — セットアップ手順

> 🤖 AI（Muse・Claudeなど）で作業するときは、まず [`AGENTS.md`](AGENTS.md) を読んでください。取引の登録ルールやNotionの構成がまとまっています。

ブラウザ(アプリ)とNotionの間に立つ「中継役」です。Notionのトークンはこの
Workerの中だけに保管され、ブラウザやGitHubには出ません。

---

## 0. 前提
- Cloudflareアカウント（無料）
- Node.js が入っていること（`node -v` で確認）
- このフォルダ（worker.js と wrangler.toml がある場所）でコマンドを実行します

---

## 1. Notion側の準備（まだなら）
1. https://www.notion.so/my-integrations で連携を作成（Internal）
2. トークン（`ntn_…`）を控える ※後で使う
3. 取引・月・カテゴリ・口座の4つのDBそれぞれで
   「…」→「コネクト」→ 作った連携を追加（これを忘れるとアクセス不可）

---

## 2. デプロイ（このフォルダで実行）

```bash
# 初回だけ：Cloudflareにログイン（ブラウザが開きます）
npx wrangler login

# Notionトークンを secret として登録（プロンプトに貼り付け。画面には残りません）
npx wrangler secret put NOTION_TOKEN

# 公開
npx wrangler deploy
```

デプロイが成功すると、こんなURLが表示されます：
`https://kakeibo.＜あなたのサブドメイン＞.workers.dev`
このURLが、アプリから叩く「自分のサーバー」になります。

---

## 3. 動作テスト（curl）

```bash
# あなたのWorkerのURLに置き換えてください
BASE="https://kakeibo.xxxx.workers.dev"

# (a) カテゴリ・口座の一覧が取れるか（プルダウン用）
curl "$BASE/options"

# (b) ある月の集計が取れるか
curl "$BASE/summary?month=2026-06"

# (c) 取引を1件追加（テスト）
curl -X POST "$BASE/add" \
  -H "Content-Type: application/json" \
  -d '{"date":"2026-06-02","amount":300,"category":"衣服","account":"楽天カード","memo":"テスト追加"}'
```

(c)を実行したらNotionの取引DBを見てください。
- 取引が1件増え、(C)月 が「2026-06」に自動で紐づく
- 月DBに「2026-06」ページが無ければ自動で作られ、予算10万が入る

うまくいかない時は、返ってくる `error` のメッセージを見てください。
よくある原因は「DBを連携に共有し忘れ」と「カテゴリ名の表記ゆれ」です。

---

## 4. APIの仕様（アプリから使う）

### GET /options
プルダウン用。カテゴリ（収支種類つき）と口座の一覧を返す。

### GET /summary?month=YYYY-MM
その月の集計。返り値の主なフィールド：
- `income` 収入合計
- `variableExpense` 変動費（予算の対象）
- `fixedExpense` 固定費（別枠）
- `budget` / `budgetRemaining` / `budgetUsedPct` 予算と残りと使用率
- `byCategory` カテゴリ別 { 名前: { amount, kind } }
- `byAccount` 口座別 { 名前: { out, in } }
- `transactions` 取引一覧

### POST /add
取引追加。body:
```json
{ "date":"2026-06-02", "amount":300, "category":"衣服", "account":"楽天カード", "memo":"シャツ" }
```
- カテゴリの「収支種類」は自動判定（収入/支出/固定費/移動/NMD）
- 日付から月を判定し、月ページを自動作成してリレーションを貼る

---

## 補足：収支種類の扱い
- 収入 → 収入に加算
- 支出 → 変動費（予算から引く）
- 固定費 → 別枠で集計（予算には含めない）
- 移動 / NMD → 集計から除外

---

## くらしログ（家計簿＋日記）2026-12-10〜
- `kurashi.html`：家計簿と日記を1つにまとめたアプリ。ホーム画面にはこれを追加する（アイコン `kurashi-*.png`、設定 `kurashi.webmanifest`）。
  - 下のタブ「1日」：その日のお金（家計簿）・つぶやき・日記を1画面で見る。日付は ‹ › と日付タップで移動。
  - 「家計簿」タブ＝`index2.html`、「日記」タブ＝`diary.html` をそのまま中に表示。
- `diary.html`：日記の画面（気分の画像 `1〜5.jpeg` も）。日記を直すときはこのファイルを直す。
- データは今まで通り Notion。キーは Worker 側（家計簿 `dry-shadow-b5c5`、日記 `divine-voice-245a`）。

---

## ファイルの構成（2026-12-18 に一本化）
元ファイルは**このリポジトリだけ**です（LIFELOG リポジトリは `kurashi.html#diary` への転送ページだけになりました）。

| ファイル | 役割 |
|---|---|
| `kurashi.html` | アプリの入口（1日・家計簿・日記） |
| `index2.html` / `diary.html` | 家計簿／日記の画面 |
| `index.html` | 旧い入口。`kurashi.html` へ転送するだけ |
| `theme.css` / `theme-money.css` | 色・書体（変えるときはここ） |
| `auth.js` | 合言葉の入力と送信 |
| `worker.js` + `wrangler.toml` | 家計簿用 Worker（`dry-shadow-b5c5`） |
| `diary-worker/` | 日記・つぶやき用 Worker（`divine-voice-245a`）。LIFELOG から移動 |

## 合言葉をかける（任意）
Worker に合言葉を登録すると、URL を知っているだけの人はデータを読み書きできなくなります。
**家計簿用・日記用の両方**に、同じ値を登録してください。

```bash
# 家計簿用（このフォルダ）
npx wrangler secret put APP_PASSCODE
# 日記用
cd diary-worker && npx wrangler secret put APP_PASSCODE
```

1. 先に、両方の Worker のコードを更新する（`worker.js` と `diary-worker/worker.js`）
2. 次に `APP_PASSCODE` を登録する
3. アプリを開くと合言葉を聞かれる。はじめの1回だけ入力すれば、その端末に保存される

登録しないあいだは、今までどおり合言葉なしで使えます。日本語の合言葉も使えます。

## デザインの統一（2026-12-18）
くらしログ・家計簿・日記を「シンプルでかわいい」見た目に揃えました。
- `theme.css`：3画面で共通の色・書体（Zen Maru Gothic）・角丸。**色を変えたいときは、まずこの `:root` だけ触る**
- `theme-money.css`：家計簿（`index2.html`）だけの見た目
- 配色：クリーム地 ＋ ロゴのクマの青（メイン）＋ パステルのピンク／ミント／バターの差し色
- 日記を直すときは `diary.html`（このリポジトリ）を直す
