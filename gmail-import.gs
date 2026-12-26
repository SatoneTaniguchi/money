/**
 * くらしログ：Gmail → 取り込み窓口（/inbox）
 *
 * あなたの Google アカウントの「Google Apps Script」で動かします（無料。AIは使わず、決まった書式を読むだけ）。
 * カード会社の通知メールを5分おきに読んで、窓口に送ります。送った分は取引候補に入り、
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
// 楽天カードは「【速報版】カード利用のお知らせ」（日付・金額だけ。利用直後）と「カード利用のお知らせ」（確定版。店名つき。数日後）の2種類。
// 件名で読み方を切り替える。
var SOURCES = [
  { name: '楽天カード', query: 'from:info@mail.rakuten-card.co.jp subject:カード利用のお知らせ', parse: parseRakutenAny },
  // PayPayの「送金受取り」（人からお金を受け取った分）。アプリの通知が来ないため、メールで拾う。送金した側のメールは、アプリの通知と二重になるので読まない。
  { name: 'PayPay受取り', query: 'from:paypay-corp.co.jp subject:送金受取りが完了しました', parse: parsePayPayReceive },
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
    // 速報メールを先に、確定版メールをあとに送るため、古い順に処理する（窓口が「同じ取引」を正しく1件にまとめられる）
    var threads = GmailApp.search(src.query + ' -label:' + DONE_LABEL + ' newer_than:30d', 0, 100).reverse();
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
  try { return src.parse(msg.getPlainBody(), msg.getId(), msg.getDate(), msg.getSubject()); }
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

function parseRakutenAny(body, messageId, mailDate, subject) {
  return /速報版/.test(subject || '') ? parseRakutenSokuho(body, messageId) : parseRakutenCard(body, messageId);
}

// ---------- 楽天カード「【速報版】カード利用のお知らせ」 ----------
// 利用日・利用者・利用金額だけ（店名なし）。確定版が届いたら、同じ取引として窓口が1件にまとめる。
function parseRakutenSokuho(body, messageId) {
  var out = [];
  var re = /■利用日:\s*(\d{4})\/(\d{2})\/(\d{2})\s*[\r\n]+■利用者:[^\r\n]*[\r\n]+■利用金額:\s*([\d,]+)\s*円/g;
  var m, i = 0;
  while ((m = re.exec(body)) !== null) {
    i++;
    out.push({
      source: 'rakuten_mail',
      id: messageId + '#' + i,
      at: m[1] + '-' + m[2] + '-' + m[3],
      amount: Number(m[4].replace(/,/g, '')),
      raw: '楽天カード速報版メール',
    });
  }
  return out;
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

// ---------- PayPay「送金受取りが完了しました」 ----------
// 送金者の名前・日時・金額・決済番号を読む。受け取りなので、窓口には dir:'in'（収入）として送る。
function parsePayPayReceive(body, messageId, mailDate, subject) {
  var text = String(body || '').replace(/\u3000/g, ' ').replace(/^[> ]+/gm, '');
  var am = text.match(/([\d,]+)\s*円/);
  if (!am) throw new Error('金額が見つかりません');
  var nm = text.match(/送金者\s*[\r\n]+\s*([^\r\n]+)/) || text.match(/送金者[:：]?\s*([^\s\r\n]+)/);
  var name = nm ? nm[1].trim() : '';
  var dm = text.match(/(\d{4})年(\d{1,2})月(\d{1,2})日\s*(\d{1,2})時(\d{1,2})分/);
  var at;
  if (dm) at = dm[1] + '-' + pad2(dm[2]) + '-' + pad2(dm[3]) + 'T' + pad2(dm[4]) + ':' + pad2(dm[5]) + ':00+09:00';
  else at = Utilities.formatDate(mailDate, 'Asia/Tokyo', "yyyy-MM-dd'T'HH:mm:ssXXX");
  var idm = String(subject || '').match(/決済番号[:：]?\s*(\d{8,})/) || text.match(/決済番号\s*[\r\n:：]*\s*(\d{8,})/);
  return [{
    source: 'paypay_mail',
    id: idm ? idm[1] : messageId,
    at: at,
    store: name,
    amount: Number(am[1].replace(/,/g, '')),
    dir: 'in',
    raw: 'PayPay送金受取りメール' + (name ? '（送金者 ' + name + '）' : ''),
  }];
}
function pad2(n) { n = String(n); return n.length < 2 ? '0' + n : n; }

// node でのテスト用（Apps Script の中では無視される）
if (typeof module !== 'undefined') module.exports = { parsePayPayReceive: parsePayPayReceive, parseRakutenCard: parseRakutenCard, parseRakutenSokuho: parseRakutenSokuho, parseRakutenAny: parseRakutenAny };
