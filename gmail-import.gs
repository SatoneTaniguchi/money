/**
 * くらしログ：Gmail → 取り込み窓口（/inbox）
 *
 * あなたの Google アカウントの「Google Apps Script」で動かします（無料。AIは使わず、決まった書式を読むだけ）。
 * カード会社の通知メールを数分おきに読んで、窓口に送ります。送った分は取引候補に入り、
 * アプリの「確認」タブで確定するまで、家計簿には入りません。
 *
 * 設定（最初の1回だけ）
 *   1. https://script.google.com で「新しいプロジェクト」を作り、このファイルの中身を貼り付けて保存。
 *   2. 左の「プロジェクトの設定」→「スクリプト プロパティ」に、名前 INBOX_KEY ・値 ＝ Cloudflare に登録した INBOX_KEY と同じ文字列 を追加。
 *      （この値は人だけが扱う。このファイルや GitHub には書かない）
 *   3. 関数 setup を1回実行（Gmail へのアクセスを許可）。5分おきの実行が登録されます。
 *   4. 動作確認：関数 run を手動で実行 →「実行ログ」に「送信 n件」と出れば成功。
 *
 * 仕組み
 *   ・読んだメールのスレッドには、Gmail のラベル「くらしログ取込済み」を付けます（次回は読まない）。
 *   ・同じ取引を2回送っても、窓口が目印（メールID#行番号）で無視します。ラベルを外しても二重にはなりません。
 *   ・メール本文は窓口に送りません（日付・店名・金額・短い要点だけ）。
 */

var API = 'https://dry-shadow-b5c5.fituni19taniguchi.workers.dev/inbox';
var DONE_LABEL = 'くらしログ取込済み';

// 取り込む対象（メールの検索条件 → 読み方）。書式を確認できたものだけ入れてある
var SOURCES = [
  { name: '楽天カード', query: 'from:info@mail.rakuten-card.co.jp subject:カード利用のお知らせ', parse: parseRakutenCard },
];

function setup() {
  GmailApp.createLabel(DONE_LABEL);   // 既にあれば何もしない扱いにするため、失敗しても続行
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'run') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('run').timeBased().everyMinutes(5).create();
}

function run() {
  var key = PropertiesService.getScriptProperties().getProperty('INBOX_KEY');
  if (!key) throw new Error('スクリプト プロパティに INBOX_KEY を登録してください');
  var label = GmailApp.getUserLabelByName(DONE_LABEL) || GmailApp.createLabel(DONE_LABEL);
  var sent = 0, failed = 0;
  SOURCES.forEach(function (src) {
    var threads = GmailApp.search(src.query + ' -label:' + DONE_LABEL + ' newer_than:30d', 0, 30);
    threads.forEach(function (th) {
      var ok = true;
      th.getMessages().forEach(function (msg) {
        parseRakutenCardSafe(src, msg).forEach(function (item) {
          var r = post(key, item);
          if (r) sent++; else { failed++; ok = false; }
        });
      });
      if (ok) th.addLabel(label);   // 全部送れたスレッドだけ「取込済み」にする（失敗分は次回やり直す）
    });
  });
  Logger.log('送信 ' + sent + '件／失敗 ' + failed + '件');
}

function parseRakutenCardSafe(src, msg) {
  try { return src.parse(msg.getPlainBody(), msg.getId(), msg.getDate()); }
  catch (e) { Logger.log('読み取れませんでした（' + msg.getId() + '）: ' + e.message); return []; }
}

function post(key, item) {
  var res = UrlFetchApp.fetch(API, {
    method: 'post', contentType: 'application/json', headers: { 'X-Inbox-Key': key },
    payload: JSON.stringify(item), muteHttpExceptions: true,
  });
  var code = res.getResponseCode();
  if (code !== 200) { Logger.log('窓口の返事 ' + code + ': ' + res.getContentText().slice(0, 120)); return false; }
  return true;
}

// ---------- 楽天カード「カード利用のお知らせ（確定版）」 ----------
// 1通に複数件。各件が「■利用日: / ■利用先: / ■利用金額:」の並び。
function parseRakutenCard(body, messageId, mailDate) {
  var out = [];
  var re = /■利用日:\s*(\d{4})\/(\d{2})\/(\d{2})\s*[\r\n]+■利用先:\s*([^\r\n]+)[\s\S]*?■利用金額:\s*([\d,]+)\s*円/g;
  var m, i = 0;
  while ((m = re.exec(body)) !== null) {
    i++;
    out.push({
      source: 'rakuten_stmt',
      id: messageId + '#' + i,                                  // メールID＋行番号（再送しても二重にならない目印）
      at: m[1] + '-' + m[2] + '-' + m[3],                       // 利用日
      store: m[4].replace(/\u3000/g, ' ').trim(),               // 利用先（全角スペースは半角に）
      amount: Number(m[5].replace(/,/g, '')),
      raw: '楽天カード確定版メール',
    });
  }
  return out;
}

// node でのテスト用（Apps Script の中では無視される）
if (typeof module !== 'undefined') module.exports = { parseRakutenCard: parseRakutenCard };
