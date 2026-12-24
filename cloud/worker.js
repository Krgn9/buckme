// Το cloud του BuckMe (Cloudflare Workers, δωρεάν πακέτο). Κάνει τρία πράγματα:
//  /ics   κατεβάζει ένα ημερολόγιο που ο browser δεν μπορεί (CORS) και το επιστρέφει, χωρίς να το κρατά
//  /sync  κρατά κρυπτογραφημένες αλλαγές ανά κωδικό συγχρονισμού. Το κλειδί δεν φεύγει ποτέ από τις συσκευές,
//         άρα ούτε ο κάτοχος του λογαριασμού μπορεί να διαβάσει τα δεδομένα.
//  /push  χτυπάει το κινητό τις ώρες που ζήτησε η εφαρμογή. Ξέρει μόνο ώρες: το κείμενο μένει στο κινητό και το βάζει το sw.js
import { DurableObject } from "cloudflare:workers";

const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization,content-type", "access-control-allow-methods": "POST", "access-control-max-age": "86400" };
const MAX_BODY = 1_500_000, MAX_BOX = 20_000_000, PAGE = 1_000_000, MAX_ICS = 10_000_000;
const json = (o, status = 200) => Response.json(o, { status, headers: { ...CORS, "cache-control": "no-store" } });

// ένα κουτί για κάθε κωδικό: αλλαγές στη σειρά που έφτασαν, ίδια σειρά για όλες τις συσκευές
export class SyncBox extends DurableObject {
  exists() { return this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name='log'").toArray().length > 0 }
  sync({ since, push, create }) {
    const sql = this.ctx.storage.sql;
    if (!this.exists()) {
      if (!create) return { error: "missing" };
      sql.exec("CREATE TABLE log (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, body TEXT NOT NULL)");
    }
    if (push) {
      // shortcut: το ιστορικό δεν συμπυκνώνεται, χωράει δεκάδες χιλιάδες αλλαγές· αν γεμίσει, θέλει snapshot
      if (sql.databaseSize > MAX_BOX) return { error: "full" };
      sql.exec("INSERT OR IGNORE INTO log (id, body) VALUES (?, ?)", push.id, push.body); // το ίδιο id δεύτερη φορά = επανάληψη μετά από κομμένη σύνδεση
    }
    const rows = []; let size = 0, more = false;
    for (const r of sql.exec("SELECT seq, id, body FROM log WHERE seq > ? ORDER BY seq", since)) {
      if (rows.length && size + r.body.length > PAGE) { more = true; break }
      rows.push(r); size += r.body.length;
    }
    return { rows, more };
  }
  async wipe() { await this.ctx.storage.deleteAll() }
}

// ---------- ειδοποιήσεις στο κινητό (Web Push χωρίς περιεχόμενο) ----------
const PUSH_HOST = /^(fcm\.googleapis\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*notify\.windows\.com)$/;
const u64 = b => btoa(typeof b === "string" ? b : String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function sendPush(env, endpoint) {
  const { d, x, y, pub } = JSON.parse(env.VAPID), key = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", d, x, y }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const head = u64('{"typ":"JWT","alg":"ES256"}') + "." + u64(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 43200, sub: "https://krgn9.github.io/buckme/" }));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(head));
  const r = await fetch(endpoint, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(15000), headers: { authorization: `vapid t=${head}.${u64(sig)}, k=${pub}`, ttl: "86400", urgency: "normal", "content-length": "0" } });
  return r.status;
}
// ένα ξυπνητήρι ανά συσκευή
export class PushBox extends DurableObject {
  async plan({ endpoint, times }) {
    if (!times.length) return this.wipe();
    await this.ctx.storage.put({ endpoint, times, tries: 0 }); await this.ctx.storage.setAlarm(times[0]);
  }
  async wipe() { await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll() }
  async alarm() {
    const { storage } = this.ctx, endpoint = await storage.get("endpoint"), times = (await storage.get("times")) || [], tries = (await storage.get("tries")) || 0;
    if (!endpoint) return;
    let status = 0; try { status = await sendPush(this.env, endpoint) } catch (e) {}
    if (status === 404 || status === 410) return this.wipe(); // η συσκευή τις έκλεισε
    if ((status < 200 || status >= 300) && tries < 3) { await storage.put("tries", tries + 1); await storage.setAlarm(Date.now() + 600000); return }
    const rest = times.filter(t => t > Date.now() + 1000);
    if (!rest.length) return this.wipe();
    await storage.put({ times: rest, tries: 0 }); await storage.setAlarm(rest[0]);
  }
}

const CAL_HOST = /^(p\d+-[a-z]+\.icloud\.com|[a-z-]+\.icloud\.com|calendar\.google\.com|outlook\.(live|office365|office)\.com)$/;
function calUrl(s, base) {
  let u; try { u = new URL(String(s).replace(/^webcals?:/i, "https:"), base) } catch { return null }
  return u.protocol === "https:" && !u.port && !u.username && CAL_HOST.test(u.hostname) ? u : null;
}
async function ics(url) {
  let u = calUrl(url);
  if (!u) return json({ error: "host" }, 400);
  let r;
  for (let hop = 0; ; hop++) { // οι ανακατευθύνσεις ελέγχονται μία μία, για να μη βγει σε άλλον server
    r = await fetch(u, { redirect: "manual", signal: AbortSignal.timeout(15000), headers: { "user-agent": "BuckMe-Calendar", accept: "text/calendar" } });
    if (r.status < 300 || r.status >= 400) break;
    u = calUrl(r.headers.get("location"), u);
    if (!u || hop >= 3) return json({ error: "redirect" }, 502);
  }
  if (!r.ok) return json({ error: "upstream", status: r.status }, 502);
  const chunks = []; let n = 0;
  for await (const c of r.body) { n += c.length; if (n > MAX_ICS) return json({ error: "too big" }, 413); chunks.push(c) }
  const text = await new Blob(chunks).text();
  if (!text.trimStart().startsWith("BEGIN:VCALENDAR")) return json({ error: "not a calendar" }, 502);
  return new Response(text, { headers: { ...CORS, "content-type": "text/calendar; charset=utf-8", "cache-control": "no-store" } });
}

export default {
  async fetch(req, env, ctx) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    const path = new URL(req.url).pathname;
    if (req.method !== "POST" || (path !== "/ics" && path !== "/sync" && path !== "/push")) return json({ error: "not found" }, 404);
    const { success } = await env.LIMIT.limit({ key: path + (req.headers.get("cf-connecting-ip") || "") });
    if (!success) return json({ error: "slow down" }, 429);
    if (+(req.headers.get("content-length") || MAX_BODY * 2) > MAX_BODY + 1000) return json({ error: "too big" }, 413);
    let b; try { b = await req.json() } catch { return json({ error: "json" }, 400) }
    if (!b || typeof b !== "object") return json({ error: "json" }, 400);
    try {
      if (path === "/ics") return await ics(b.url);
      const token = (req.headers.get("authorization") || "").replace(/^Bearer /, "");
      if (!/^[0-9a-f]{64}$/.test(token)) return json({ error: "auth" }, 401);
      const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
      const name = [...new Uint8Array(hash)].map(x => x.toString(16).padStart(2, "0")).join("");
      if (path === "/push") {
        const pb = ctx.exports.PushBox.getByName(name);
        if (b.wipe === true) { await pb.wipe(); return json({ ok: true }) }
        let u; try { u = new URL(b.endpoint) } catch { return json({ error: "endpoint" }, 400) }
        if (u.protocol !== "https:" || u.port || u.username || !PUSH_HOST.test(u.hostname) || b.endpoint.length > 1000) return json({ error: "endpoint" }, 400);
        const now = Date.now();
        if (!Array.isArray(b.times) || b.times.length > 100 || !b.times.every(t => Number.isSafeInteger(t) && t < now + 400 * 86400000)) return json({ error: "times" }, 400);
        await pb.plan({ endpoint: b.endpoint, times: [...new Set(b.times)].filter(t => t > now).sort((a, c) => a - c) });
        if (b.test === true) { const st = await sendPush(env, b.endpoint); return json({ ok: st >= 200 && st < 300, status: st }) }
        return json({ ok: true });
      }
      const box = ctx.exports.SyncBox.getByName(name);
      if (b.wipe === true) { await box.wipe(); return json({ ok: true }) }
      const p = b.push;
      if (!Number.isSafeInteger(b.since) || b.since < 0) return json({ error: "since" }, 400);
      if (p && !(typeof p.id === "string" && /^[\w-]{8,64}$/.test(p.id) && typeof p.body === "string" && p.body.length <= MAX_BODY)) return json({ error: "push" }, 400);
      const out = await box.sync({ since: b.since, push: p ? { id: p.id, body: p.body } : null, create: b.create === true });
      return json(out, out.error === "missing" ? 404 : out.error === "full" ? 507 : 200);
    } catch (e) { return json({ error: "server" }, 502) }
  },
};
