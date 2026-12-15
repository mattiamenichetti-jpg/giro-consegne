// Roonito Logistics — notifiche della baia (service worker)
// Riceve gli avvisi anche con l'app chiusa. Su Android i pulsanti Sì / No sono direttamente nella notifica.
const FN = "https://eozcgkfdjuvvsanvzepq.supabase.co/functions/v1/baia-notifiche";
const KEY = "sb_publishable_SRUQv4I-ZxmPaw2F9hmNJg_Rj1UJN-0";

self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (e) { e.waitUntil(self.clients.claim()); });

self.addEventListener("push", function (e) {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { title: "Roonito", body: e.data ? e.data.text() : "" }; }
  const opts = {
    body: d.body || "", icon: "icon-192.png", badge: "icon-192.png", data: d,
    tag: d.type === "ask" ? "baia-ask" : "baia-" + (d.type || "info"), renotify: true,
    requireInteraction: d.type === "ask", vibrate: [250, 120, 250]
  };
  if (d.type === "ask") opts.actions = [{ action: "si", title: "✅ Sì, sto caricando" }, { action: "no", title: "🚚 No, sono partito" }];
  e.waitUntil(self.registration.showNotification(d.title || "Roonito", opts));
});

function openUrl(url) {
  const full = new URL(url || "index.html", self.registration.scope).href;
  return self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
    for (const c of list) { if (c.url.indexOf(self.registration.scope) === 0 && "navigate" in c) return c.navigate(full).then(function (w) { return (w || c).focus(); }); }
    return self.clients.openWindow(full);
  });
}

self.addEventListener("notificationclick", function (e) {
  const d = e.notification.data || {};
  e.notification.close();
  if (d.type === "ask" && (e.action === "si" || e.action === "no")) {
    // risposta direttamente dalla notifica, senza aprire l'app
    e.waitUntil(
      fetch(FN, { method: "POST", headers: { "Content-Type": "application/json", apikey: KEY }, body: JSON.stringify({ action: "answer", driverId: d.driverId, up: d.up, sig: d.sig, answer: e.action }) })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          if (!j || !j.ok) return openUrl(d.url);
          return self.registration.showNotification(e.action === "no" ? "✅ Baia liberata" : "👍 Ok, continua pure", {
            body: e.action === "no" ? "Partenza registrata. Buon giro!" : "Ti richiedo tra 10 minuti.", tag: "baia-ok", icon: "icon-192.png"
          });
        })
        .catch(function () { return openUrl(d.url); })
    );
    return;
  }
  e.waitUntil(openUrl(d.url));   // iPhone (niente pulsanti) o tocco sulla notifica: apro l'app con la domanda
});
