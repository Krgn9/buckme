// Προαιρετικός, δωρεάν proxy για Cloudflare Workers: κατεβάζει το ημερολόγιό σου και προσθέτει την κεφαλίδα CORS
// που λείπει από το iCloud, ώστε η εφαρμογή να το διαβάζει αυτόματα. Δέχεται μόνο γνωστούς παρόχους ημερολογίου.
const ALLOWED = [/(^|\.)icloud\.com$/, /^calendar\.google\.com$/, /(^|\.)outlook\.(office365|live)\.com$/];
export default {
  async fetch(req) {
    const cors = { "access-control-allow-origin": "*" };
    let target;
    try { target = new URL(new URL(req.url).searchParams.get("url").replace(/^webcal/i, "https")); } catch { return new Response("λείπει το ?url=", { status: 400, headers: cors }); }
    if (target.protocol !== "https:" || !ALLOWED.some(r => r.test(target.hostname))) return new Response("δεν επιτρέπεται", { status: 403, headers: cors });
    const r = await fetch(target, { headers: { "user-agent": "BuckMe" } });
    return new Response(r.body, { status: r.status, headers: { ...cors, "content-type": "text/calendar; charset=utf-8", "cache-control": "no-store" } });
  },
};
