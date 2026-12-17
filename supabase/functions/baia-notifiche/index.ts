// Roonito Logistics — notifiche della baia di carico (Supabase Edge Function "baia-notifiche")
//
// Cosa fa:
//  - ogni minuto (chiamata "tick" dal cron): chi e' su in baia da 20 minuti riceve
//    "Stai ancora caricando?"; se risponde Si', la domanda torna dopo 10 minuti, e cosi' via.
//  - risposta "No, sono partito": libera la baia (come "Parto adesso") anche se il GPS non l'ha visto.
//  - quando si libera un posto in baia: notifica "Baia libera" a chi e' giu' in attesa.
//  - chi resta in baia piu' di 60 minuti esce in automatico (la baia si libera) e riceve un avviso.
// Nessuna chiave da configurare: le chiavi delle notifiche si creano da sole al primo avvio.
// IMPORTANTE: nelle impostazioni della funzione togli "Enforce JWT Verification" (Verify JWT = off).

import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const FIRST_ASK_MIN = 20;   // prima domanda dopo 20 minuti in baia
const NEXT_ASK_MIN = 10;    // poi ogni 10 minuti
const MAX_BAY_MIN = 60;     // dopo 60 minuti in baia: uscita automatica
const IN_BAY = ["UP", "WAIT", "LOADING"];
const MAX_LOGS = 500;

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

// ---------- configurazione (chiavi create da sole) ----------
type Conf = { vapidPublic: string; vapidPrivate: string; secret: string };
let confCache: Conf | null = null;
async function conf(): Promise<Conf> {
  if (confCache) return confCache;
  const { data } = await db.from("push_config").select("value").eq("id", "main").maybeSingle();
  if (data && data.value && data.value.vapidPublic) { confCache = data.value as Conf; return confCache; }
  const k = webpush.generateVAPIDKeys();
  const rnd = crypto.getRandomValues(new Uint8Array(32));
  const value: Conf = { vapidPublic: k.publicKey, vapidPrivate: k.privateKey, secret: btoa(String.fromCharCode(...rnd)) };
  // se due chiamate partono insieme vince la prima: rileggo
  await db.from("push_config").upsert({ id: "main", value }, { onConflict: "id", ignoreDuplicates: true });
  const again = await db.from("push_config").select("value").eq("id", "main").single();
  confCache = again.data!.value as Conf;
  return confCache;
}

async function sign(text: string): Promise<string> {
  const c = await conf();
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(c.secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
  return Array.from(sig.slice(0, 16)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- invio notifiche ----------
async function sendTo(driverIds: string[], payload: Record<string, unknown>) {
  if (!driverIds.length) return 0;
  const c = await conf();
  webpush.setVapidDetails("mailto:noreply@roonito.app", c.vapidPublic, c.vapidPrivate);
  const { data: subs } = await db.from("push_iscrizioni").select("*").in("driver_id", driverIds);
  let sent = 0;
  for (const s of subs || []) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), { TTL: 600, urgency: "high" });
      sent++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) await db.from("push_iscrizioni").delete().eq("endpoint", s.endpoint);   // telefono non piu' iscritto
    }
  }
  return sent;
}

function clock(ts: number) {
  return new Intl.DateTimeFormat("it-IT", { timeZone: "Europe/Rome", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date(ts));
}
function upTs(s: Record<string, any>): number {
  return Number((s.timestamps && s.timestamps.UP) || s.lastUpdate || 0);
}

// ---------- stato della baia (stessa riga usata dall'app, con controllo di versione) ----------
async function readBay() {
  const { data, error } = await db.from("baia_stato").select("payload,version").eq("id", "main").single();
  if (error) throw error;
  return { payload: data.payload as Record<string, any>, version: Number(data.version) };
}
// modifica la baia come fa l'app: rileggo e riprovo se nel frattempo qualcuno ha salvato
async function mutateBay(fn: (p: Record<string, any>) => boolean): Promise<boolean> {
  for (let i = 0; i < 6; i++) {
    const row = await readBay();
    const p = structuredClone(row.payload);
    p.activeSessions = p.activeSessions || []; p.assignments = p.assignments || []; p.logs = p.logs || [];
    if (!fn(p)) return false;
    const { data } = await db.from("baia_stato")
      .update({ payload: p, version: row.version + 1, updated_at: new Date().toISOString() })
      .eq("id", "main").eq("version", row.version).select("version");
    if (data && data.length) return true;
    await new Promise((r) => setTimeout(r, 150 + Math.random() * 300));
  }
  return false;
}
function pushLog(p: Record<string, any>, s: Record<string, any>, label: string, ts: number) {
  const id = "log_" + ts + "_" + s.vanId + "_" + label.slice(0, 4);
  if (p.logs.some((l: any) => l.id === id)) return;
  p.logs.unshift({ id, timeStr: clock(ts), ts, driverName: s.driverName, vanId: s.vanId, route: s.route, label });
  if (p.logs.length > MAX_LOGS) p.logs.length = MAX_LOGS;
}

// ---------- "baia libera": avviso chi e' giu' in attesa ----------
async function notifyFreed(p: Record<string, any>, exclude: string[] = []) {
  const inBay = (p.activeSessions || []).filter((s: any) => IN_BAY.includes(s.step));
  const free = Number(p.capacity || 2) - inBay.length;
  if (free <= 0) return 0;
  const waiting = (p.activeSessions || []).filter((s: any) => s.step === "ARRIVED").map((s: any) => String(s.driverId)).filter((id: string) => !exclude.includes(id));
  return await sendTo(waiting, {
    type: "free", title: "🟢 Baia libera",
    body: free === 1 ? "Si è liberato un posto in baia: puoi salire a caricare." : "Si sono liberati " + free + " posti in baia: puoi salire a caricare.",
    url: "index.html",
  });
}
async function saveInBay(ids: string[]) {
  await db.from("push_stato").upsert({ driver_id: "__baia__", session_key: JSON.stringify(ids.sort()), next_at: new Date().toISOString() }, { onConflict: "driver_id" });
}

// ---------- ogni minuto ----------
async function tick() {
  const now = Date.now();
  let { payload: p } = await readBay();
  // uscita automatica: chi e' in baia da piu' di un'ora libera il posto
  let expelled: string[] = [];
  const tooLong = (s: any) => IN_BAY.includes(s.step) && upTs(s) > 0 && now - upTs(s) >= MAX_BAY_MIN * 60000;
  if ((p.activeSessions || []).some(tooLong)) {
    let after: Record<string, any> | null = null;
    const ok = await mutateBay((q) => {
      const out = q.activeSessions.filter(tooLong);
      if (!out.length) return false;
      expelled = out.map((s: any) => String(s.driverId));
      out.forEach((s: any) => pushLog(q, s, "4. Uscita automatica dalla baia (oltre " + MAX_BAY_MIN + " min) — baia liberata", now));
      q.activeSessions = q.activeSessions.filter((s: any) => !expelled.includes(String(s.driverId)));
      q.assignments = q.assignments.filter((a: any) => !expelled.includes(String(a.driverId)));
      after = q;
      return true;
    });
    if (ok && after) {
      p = after;
      await sendTo(expelled, {
        type: "out", title: "⏰ Sei uscito dalla baia",
        body: "Eri in baia da più di un'ora: ti ho fatto uscire in automatico e la baia è libera. Se stai ancora caricando, rientra dall'app.",
        url: "index.html",
      });
    } else expelled = [];
  }
  const sessions: any[] = p.activeSessions || [];
  const inBay = sessions.filter((s) => IN_BAY.includes(s.step));
  const { data: rows } = await db.from("push_stato").select("*");
  const st: Record<string, any> = {};
  (rows || []).forEach((r: any) => { st[r.driver_id] = r; });
  let asked = 0, freedSent = 0;

  for (const s of inBay) {
    const id = String(s.driverId), key = String(upTs(s));
    let r = st[id];
    if (!r || r.session_key !== key) {   // nuova salita in baia: prima domanda dopo 20 minuti
      r = { driver_id: id, session_key: key, next_at: new Date(upTs(s) + FIRST_ASK_MIN * 60000).toISOString(), asked: 0 };
    }
    if (now >= Date.parse(r.next_at)) {
      const sig = await sign(id + "|" + key);
      const mins = Math.round((now - upTs(s)) / 60000);
      const left = Math.max(1, MAX_BAY_MIN - mins);
      await sendTo([id], {
        type: "ask", title: "🚚 Stai ancora caricando?",
        body: "Sei in baia da " + mins + " minuti. Tocca e rispondi: Sì se stai ancora caricando, No se sei già partito." +
          (left <= 15 ? " ⚠️ Tra " + left + " minuti esci in automatico e la baia si libera." : " Dopo un'ora in baia esci in automatico."),
        driverId: id, up: key, sig,
        url: "index.html?baia=ask&d=" + encodeURIComponent(id) + "&u=" + key + "&s=" + sig,
      });
      r.next_at = new Date(now + NEXT_ASK_MIN * 60000).toISOString();   // senza risposta: richiedo tra 10 minuti
      r.asked = Number(r.asked || 0) + 1;
      asked++;
    }
    await db.from("push_stato").upsert({ driver_id: id, session_key: r.session_key, next_at: r.next_at, asked: r.asked }, { onConflict: "driver_id" });
  }
  // pulizia: chi non e' piu' in baia
  const keep = new Set(inBay.map((s) => String(s.driverId)).concat(["__baia__"]));
  const gone = Object.keys(st).filter((k) => !keep.has(k));
  if (gone.length) await db.from("push_stato").delete().in("driver_id", gone);

  // si e' liberato un posto (partenza col pulsante, col GPS o dalla notifica)? avviso chi aspetta
  const cur = inBay.map((s) => String(s.driverId));
  const prev: string[] = st["__baia__"] ? JSON.parse(st["__baia__"].session_key || "[]") : cur;
  if (prev.some((x) => !cur.includes(x))) freedSent = await notifyFreed(p, prev);   // (chi e' appena sceso non riceve "baia libera")
  await saveInBay(cur);
  return { inBay: cur.length, asked, freedSent, expelled: expelled.length };
}

// ---------- risposta del corriere ----------
async function answer(driverId: string, up: string, ans: string, sig: string) {
  if (!driverId || !up || (await sign(driverId + "|" + up)) !== sig) return { ok: false, error: "firma non valida" };
  const now = Date.now();
  if (ans === "si") {
    await db.from("push_stato").upsert({ driver_id: driverId, session_key: up, next_at: new Date(now + NEXT_ASK_MIN * 60000).toISOString() }, { onConflict: "driver_id" });
    // ancora in baia: aggiorno l'ora, cosi' la chiusura automatica dell'app (90 min senza aggiornamenti) non scatta
    await mutateBay((p) => {
      const s = p.activeSessions.find((x: any) => String(x.driverId) === driverId && String(upTs(x)) === up);
      if (!s) return false;
      s.lastUpdate = now;
      return true;
    });
    return { ok: true, result: "ancora in baia" };
  }
  if (ans === "no") {
    let freed: Record<string, any> | null = null;
    const ok = await mutateBay((p) => {
      const s = p.activeSessions.find((x: any) => String(x.driverId) === driverId && String(upTs(x)) === up && IN_BAY.includes(x.step));
      if (!s) return false;   // gia' partito (pulsante o GPS): niente da fare
      p.activeSessions = p.activeSessions.filter((x: any) => String(x.driverId) !== driverId);
      p.assignments = p.assignments.filter((x: any) => String(x.driverId) !== driverId);
      pushLog(p, s, "4. Parto adesso (Baia liberata) — dalla notifica", now);
      freed = p;
      return true;
    });
    await db.from("push_stato").delete().eq("driver_id", driverId);
    if (ok && freed) {
      await notifyFreed(freed);
      const inBay = ((freed as any).activeSessions || []).filter((s: any) => IN_BAY.includes(s.step)).map((s: any) => String(s.driverId));
      await saveInBay(inBay);
    }
    return { ok: true, result: ok ? "baia liberata" : "eri gia' partito" };
  }
  return { ok: false, error: "risposta sconosciuta" };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const b = await req.json().catch(() => ({}));
    if (b.action === "tick") return json(await tick());
    if (b.action === "key") return json({ key: (await conf()).vapidPublic });
    if (b.action === "subscribe") {
      const sub = b.sub || {};
      if (!b.driverId || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return json({ ok: false, error: "dati mancanti" }, 400);
      await db.from("push_iscrizioni").upsert({
        endpoint: sub.endpoint, driver_id: String(b.driverId), driver_name: String(b.driverName || ""),
        p256dh: sub.keys.p256dh, auth: sub.keys.auth, updated_at: new Date().toISOString(),
      }, { onConflict: "endpoint" });
      return json({ ok: true });
    }
    if (b.action === "unsubscribe") {
      if (b.endpoint) await db.from("push_iscrizioni").delete().eq("endpoint", b.endpoint);
      return json({ ok: true });
    }
    if (b.action === "answer") return json(await answer(String(b.driverId || ""), String(b.up || ""), String(b.answer || ""), String(b.sig || "")));
    if (b.action === "test") {
      if (!b.driverId) return json({ ok: false }, 400);
      const n = await sendTo([String(b.driverId)], { type: "test", title: "🔔 Notifiche attive", body: "Riceverai qui gli avvisi della baia di carico.", url: "index.html" });
      return json({ ok: n > 0, sent: n });
    }
    return json({ ok: false, error: "azione sconosciuta" }, 400);
  } catch (e) {
    return json({ ok: false, error: String((e as Error).message || e) }, 500);
  }
});
