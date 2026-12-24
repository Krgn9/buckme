// Το cloud του BuckMe (Cloudflare Workers, δωρεάν πακέτο). Κάνει δύο πράγματα:
//  /ics   κατεβάζει ένα ημερολόγιο που ο browser δεν μπορεί (CORS) και το επιστρέφει, χωρίς να το κρατά
//  /sync  κρατά κρυπτογραφημένες αλλαγές ανά κωδικό συγχρονισμού. Το κλειδί δεν φεύγει ποτέ από τις συσκευές,
//         άρα ούτε ο κάτοχος του λογαριασμού μπορεί να διαβάσει τα δεδομένα.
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
    if (req.method !== "POST" || (path !== "/ics" && path !== "/sync")) return json({ error: "not found" }, 404);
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
      const box = ctx.exports.SyncBox.getByName([...new Uint8Array(hash)].map(x => x.toString(16).padStart(2, "0")).join(""));
      if (b.wipe === true) { await box.wipe(); return json({ ok: true }) }
      const p = b.push;
      if (!Number.isSafeInteger(b.since) || b.since < 0) return json({ error: "since" }, 400);
      if (p && !(typeof p.id === "string" && /^[\w-]{8,64}$/.test(p.id) && typeof p.body === "string" && p.body.length <= MAX_BODY)) return json({ error: "push" }, 400);
      const out = await box.sync({ since: b.since, push: p ? { id: p.id, body: p.body } : null, create: b.create === true });
      return json(out, out.error === "missing" ? 404 : out.error === "full" ? 507 : 200);
    } catch (e) { return json({ error: "server" }, 502) }
  },
};
