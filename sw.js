// くらしログのプッシュ通知。届いたら Worker に文面を取りにいって表示する（画面のキャッシュはしない）
const API = "https://dry-shadow-b5c5.fituni19taniguchi.workers.dev";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("push", e => e.waitUntil((async () => {
  let title = "くらしログ", body = "クレカの引き落としを確認してください";
  try {
    const sub = await self.registration.pushManager.getSubscription();
    const d = await (await fetch(API + "/push/message", { method: "POST", body: JSON.stringify({ endpoint: sub.endpoint }) })).json();
    if (d.ok) { title = d.title; body = d.body; }
  } catch (err) {}
  await self.registration.showNotification(title, { body, icon: "ki9-192.png?v=3", tag: "card-due" });
})()));
self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (list.length) return list[0].focus();
    return self.clients.openWindow("home.html");
  })());
});
