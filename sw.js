// くらしログのプッシュ通知。届いたら Worker に文面を取りにいって表示する（画面のキャッシュはしない）
const API = "https://dry-shadow-b5c5.fituni19taniguchi.workers.dev";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("push", e => e.waitUntil((async () => {
  let title = "くらしログ", body = "新しいお知らせがあります", tag = "card-due", url = "home.html";
  try {
    const sub = await self.registration.pushManager.getSubscription();
    const d = await (await fetch(API + "/push/message", { method: "POST", body: JSON.stringify({ endpoint: sub.endpoint }) })).json();
    if (d.ok) { title = d.title; body = d.body; tag = d.tag || tag; url = d.url || url; }
  } catch (err) {}
  await self.registration.showNotification(title, { body, icon: "ki9-192.png?v=4", tag, data: { url } });
})()));
self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const url = (e.notification.data || {}).url || "home.html";
    if (list.length) { list[0].postMessage({ type: "go-tab", tab: url.split("#")[1] || "day" }); return list[0].focus(); }
    return self.clients.openWindow(url);
  })());
});
