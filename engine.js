/* BuckMe: «server» μέσα στον browser. Πορτάρισμα του server.py: ό,τι έκανε το Python (iCal, υπολογισμοί, αποθήκευση)
   γίνεται εδώ, με τα δεδομένα στο localStorage της συσκευής. Έξω βγαίνουν μόνο ο σύνδεσμος του ημερολογίου σου, για να κατέβει,
   και, αν ανοίξεις τον συγχρονισμό, οι αλλαγές σου κρυπτογραφημένες (cloud/worker.js). */
"use strict";
const WT = (() => {
  const CLOUD = "https://buckme.buckme-app.workers.dev";
  const WALLET = CLOUD;
  // ---------- αποθήκευση ----------
  const rd = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v } catch (e) { return d } };
  const wr = (k, v) => localStorage.setItem(k, JSON.stringify(v));
  const DEFAULT_CATS = [["food", "Φαγητό / ψώνια", "#22c55e"], ["out", "Βόλτες / έξω", "#f59e0b"], ["transport", "Μετακινήσεις", "#3b82f6"],
    ["bills", "Λογαριασμοί", "#a855f7"], ["shop", "Αγορές", "#ec4899"], ["health", "Υγεία", "#ef4444"], ["other", "Άλλο", "#94a3b8"]];
  const loadData = () => rd("wt_db", null) || { categories: DEFAULT_CATS.map(([id, name, color]) => ({ id, name, color })), expenses: [], goals: {}, tips: [] };
  const saveData = d => wr("wt_db", d);
  const browserTZ = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/Athens" } catch (e) { return "Europe/Athens" } };
  const cfg = () => Object.assign({ timezone: browserTZ(), all_day_hours: 8, ics_url: "", ics_proxy: "" }, rd("wt_cfg", {}));
  const setCfg = c => { wr("wt_cfg", Object.assign(rd("wt_cfg", {}), c)); enqueue([{ op: "set_cfg", cfg: c }]) };
  const setIcs = text => wr("wt_ics", { text, t: Date.now(), source: "file" });
  const clone = o => JSON.parse(JSON.stringify(o));

  // ---------- ώρες / ζώνες ----------
  const fmts = {};
  function parts(ms, tz) {
    const f = fmts[tz] || (fmts[tz] = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }));
    const o = {}; for (const p of f.formatToParts(new Date(ms))) o[p.type] = +p.value;
    return { y: o.year, m: o.month, d: o.day, H: o.hour % 24, M: o.minute, S: o.second };
  }
  const offset = (ms, tz) => { const p = parts(ms, tz); return Date.UTC(p.y, p.m - 1, p.d, p.H, p.M, p.S) - Math.floor(ms / 1000) * 1000 };
  function fromLocal(y, m, d, H, M, S, tz) { // τοπική ώρα τοίχου -> ms (το d μπορεί να ξεπερνά τον μήνα)
    const g = Date.UTC(y, m - 1, d, H || 0, M || 0, S || 0); let t = g - offset(g, tz); t = g - offset(t, tz); return t;
  }
  const p2 = n => String(n).padStart(2, "0");
  const dateStr = p => `${p.y}-${p2(p.m)}-${p2(p.d)}`;
  const dayOf = (ms, tz) => dateStr(parts(ms, tz));
  function addDays(s, n) { const [y, m, d] = s.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10) }
  const validTZ = tz => { try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true } catch (e) { return false } };

  // ---------- iCal ----------
  function unfold(text) {
    const out = [];
    for (const line of text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n")) {
      if ((line[0] === " " || line[0] === "\t") && out.length) out[out.length - 1] += line.slice(1); else out.push(line);
    }
    return out;
  }
  const unescape = s => s.split("\\n").join(" ").split("\\N").join(" ").split("\\,").join(",").split("\\;").join(";").split("\\\\").join("\\");
  function parseEvents(text) {
    const events = []; let cur = null;
    for (const line of unfold(text)) {
      if (line === "BEGIN:VEVENT") cur = [];
      else if (line === "END:VEVENT") { if (cur) events.push(cur); cur = null }
      else if (cur && line.includes(":")) {
        const i = line.indexOf(":"), head = line.slice(0, i), val = line.slice(i + 1), pr = head.split(";"), params = {};
        for (const p of pr.slice(1)) { const j = p.indexOf("="); if (j > 0) params[p.slice(0, j)] = p.slice(j + 1) }
        cur.push([pr[0].toUpperCase(), params, val]);
      }
    }
    return events;
  }
  function parseDt(val, params, tz) { // -> {ms, allday}
    if (params.VALUE === "DATE" || /^\d{8}$/.test(val)) return { ms: fromLocal(+val.slice(0, 4), +val.slice(4, 6), +val.slice(6, 8), 0, 0, 0, tz), allday: true };
    const m = val.replace(/Z$/, "").match(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)/); if (!m) throw new Error("Άκυρη ημερομηνία: " + val);
    const n = m.slice(1).map(Number);
    if (val.endsWith("Z")) return { ms: Date.UTC(n[0], n[1] - 1, n[2], n[3], n[4], n[5]), allday: false };
    return { ms: fromLocal(n[0], n[1], n[2], n[3], n[4], n[5], params.TZID && validTZ(params.TZID) ? params.TZID : tz), allday: false };
  }
  const DAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
  function expand(start, rrule, exdates, limitEnd, tz) { // βασικό RRULE: DAILY/WEEKLY/MONTHLY/YEARLY, INTERVAL, COUNT, UNTIL, BYDAY
    const r = {}; for (const p of rrule.split(";")) { const j = p.indexOf("="); if (j > 0) r[p.slice(0, j)] = p.slice(j + 1) }
    const freq = r.FREQ, interval = +(r.INTERVAL || 1), count = r.COUNT ? +r.COUNT : null;
    let until = null;
    if (r.UNTIL) { until = parseDt(r.UNTIL, {}, tz).ms; if (r.UNTIL.length === 8) until += 86400000 }
    const byday = (r.BYDAY || "").split(",").filter(Boolean).map(d => d.slice(-2));
    const sp = parts(start, tz), out = []; let n = 0;
    for (let i = 0; i <= 5000; i++) {
      let cands;
      if (freq === "DAILY") cands = [fromLocal(sp.y, sp.m, sp.d + i * interval, sp.H, sp.M, sp.S, tz)];
      else if (freq === "WEEKLY") {
        const bd = sp.d + 7 * i * interval;
        if (byday.length) {
          const wd = (new Date(Date.UTC(sp.y, sp.m - 1, bd)).getUTCDay() + 6) % 7;
          cands = byday.map(d => DAYS.indexOf(d)).sort((a, b) => a - b).map(k => fromLocal(sp.y, sp.m, bd - wd + k, sp.H, sp.M, sp.S, tz)).filter(c => c >= start);
        } else cands = [fromLocal(sp.y, sp.m, bd, sp.H, sp.M, sp.S, tz)];
      } else if (freq === "MONTHLY" || freq === "YEARLY") {
        const mm = freq === "MONTHLY" ? sp.m - 1 + i * interval : sp.m - 1, yy = sp.y + (freq === "MONTHLY" ? Math.floor(mm / 12) : i * interval), mo = ((mm % 12) + 12) % 12;
        cands = new Date(Date.UTC(yy, mo, sp.d)).getUTCMonth() === mo ? [fromLocal(yy, mo + 1, sp.d, sp.H, sp.M, sp.S, tz)] : []; // 31 του μήνα που δεν υπάρχει: παραλείπεται
      } else return [start];
      for (const c of cands) {
        if ((until != null && c > until) || c > limitEnd) return out;
        n++; if (count && n > count) return out;
        if (!exdates.has(c)) out.push(c);
      }
    }
    return out;
  }

  // ---------- τίτλοι / λέξεις αναγνώρισης ----------
  const W = "[\\p{L}\\p{N}_]";
  const RATE_RE = new RegExp("(\\d+(?:[.,]\\d+)?)\\s*(?:€|ευρώ|ευρω|eur)(?:\\s*/\\s*(?:ώρα|ωρα|h))?", "iu");
  const INSURED = new RegExp(`ενσημ${W}*|ensim${W}*|ασφαλ${W}*|κάρτα|καρτα|card`, "iu");
  const INSURED_G = new RegExp(INSURED.source, "giu");
  const CASH = new RegExp(`χωρ[ιί]ς\\s+ενσημ${W}*|μετρητ${W}*|cash|μαύρ${W}*|μαυρ${W}*`, "iu");
  const CASH_G = new RegExp(CASH.source, "giu");
  function parseTitle(title, jobs) { // «Καφέ Νίκος | 7€ | ενσημα» -> [όνομα, ωρομίσθιο, τύπος]
    const ps = title.split(/[|·]/).map(p => p.trim());
    let name = ps[0], rate = null, typ = null;
    for (const p of ps.slice(1)) {
      const m = p.match(RATE_RE);
      if (m) rate = parseFloat(m[1].replace(",", ".")); else if (CASH.test(p)) typ = "cash"; else if (INSURED.test(p)) typ = "ensima";
    }
    if (ps.length === 1) {
      const m = name.match(RATE_RE);
      if (m) { rate = parseFloat(m[1].replace(",", ".")); name = name.replace(m[0], "") }
      if (CASH.test(name)) { typ = "cash"; name = name.replace(CASH_G, "") } else if (INSURED.test(name)) { typ = "ensima"; name = name.replace(INSURED_G, "") }
      name = name.replace(/^[\s\-–,]+|[\s\-–,]+$/g, "");
    }
    const key = Object.keys(jobs).find(k => k.toLowerCase() === name.toLowerCase()), c = key ? jobs[key] : {};
    if (rate == null) rate = c.rate == null ? null : c.rate;
    if (typ == null) typ = c.type == null ? null : c.type;
    return [key || name, rate, typ];
  }
  const GR2 = [["ου", "u"], ["μπ", "b"], ["ντ", "d"], ["γκ", "g"], ["γγ", "g"], ["τζ", "j"], ["ει", "i"], ["οι", "i"], ["αι", "e"], ["αυ", "av"], ["ευ", "ev"]];
  const GR1 = {}; "αβγδεζηθικλμνξοπρσςτυφχψω".split("").forEach((c, i) => GR1[c] = ["a", "v", "g", "d", "e", "z", "i", "th", "i", "k", "l", "m", "n", "ks", "o", "p", "r", "s", "s", "t", "i", "f", "h", "ps", "o"][i]);
  const LAT = [["zz", "ts"], ["ch", "h"], ["ph", "f"], ["ou", "u"], ["oo", "u"], ["ee", "i"], ["ei", "i"], ["oi", "i"], ["ai", "e"], ["au", "av"], ["eu", "ev"], ["mp", "b"], ["nt", "d"], ["gk", "g"]];
  const SYN = { olt: "volt", kafes: "kafe", kafedes: "kafe", suvlakia: "suvlaki", pitses: "pitsa", berger: "burger", burgers: "burger", kofi: "kafe", kofe: "kafe", giros: "giro", klub: "klab", bir: "bira" };
  function norm(t) { // ίδιο κλειδί για ελληνικά, greeklish, κεφαλαία και τόνους
    t = String(t).toLowerCase().normalize("NFD").replace(/\p{Mn}/gu, "").split("-").join("").split("'").join("");
    for (const [a, b] of GR2) t = t.split(a).join(b);
    t = [...t].map(c => GR1[c] ?? c).join("");
    for (const [a, b] of LAT) t = t.split(a).join(b);
    t = t.replace(/c(?=[eiy])/g, "s").replace(/c/g, "k").replace(/q/g, "k").replace(/x/g, "ks").replace(/w/g, "o").replace(/y/g, "i").replace(/([a-z])\1+/g, "$1");
    return t.split(/\s+/).filter(Boolean).map(w => SYN[w] || w).join(" ");
  }
  function resolveJob(title, jobs) {
    const t = norm(title);
    for (const [n, j] of Object.entries(jobs)) if ((j.match || []).some(m => t.includes(norm(m)))) return [n, j];
    for (const [n, j] of Object.entries(jobs)) if (j.default) return [n, j];
    return [null, null];
  }
  // αμοιβή που αλλάζει από ημερομηνία: changes = [{from, value}], πριν από την πρώτη ισχύει το βασικό ποσό
  function payAt(j, date) { let v = (j.pay || "hourly") === "hourly" ? j.rate : j.amount; for (const c of j.changes || []) if (c.from <= date) v = c.value; return v }
  // βάρδιες που πληρώνονται τουλάχιστον κάποιες ώρες: mins = [{w: λέξη στον τίτλο, h: ώρες}]
  function paidHours(j, hours, title) { const t = norm(title || ""); return Math.max(hours, ...(j.mins || []).filter(m => t.includes(norm(m.w))).map(m => m.h)) }
  function payFor(j, hours, nd, date, title) {
    const p = j.pay || "hourly", v = payAt(j, date) || 0;
    if (p === "flat") return v * nd;
    if (p === "flat_scaled") return v * Math.max(1, hours / (j.base_hours || 8)) * nd;
    if (p === "monthly") return 0; // σταθερό ποσό τον μήνα ανά μαγαζί: μπαίνει στο summarize
    return paidHours(j, hours, title) * v;
  }
  const venueOf = (j, title) => { const t = norm(title); for (const [v, pats] of Object.entries(j.venues || {})) if (pats.some(p => t.includes(norm(p)))) return v; return null };
  const G = x => String(parseFloat(Number(x).toPrecision(6))).replace(".", ",");
  function payLabel(j, date) {
    const p = j.pay || "hourly", v = payAt(j, date);
    if (p === "flat") return `${G(v)} € ανά μέρα`;
    if (p === "flat_scaled") { const bh = j.base_hours || 8; return `${G(v)} € έως ${G(bh)} ώρες, μετά × ώρες/${G(bh)}` }
    if (p === "monthly") return `${G(v)} € τον μήνα ανά μαγαζί`;
    return v != null ? `${G(v)} €/ώρα` : "—";
  }

  // ---------- ημερολόγιο: λήψη ----------
  let memT = 0, memText = "", memSrc = "";
  async function fetchIcs(c, refresh) {
    const saved = rd("wt_ics", null);
    let src = (c.ics_url || "").trim();
    if (!src) return saved && saved.source === "file" ? saved.text : null;
    if (!refresh && memSrc === src && Date.now() - memT < 300000) return memText;
    const link = src; src = src.replace(/^webcals?:/i, "https:");
    // μέσω του cloud (το iCloud μπλοκάρει τον browser), αλλιώς απευθείας
    const tries = [[CLOUD + "/ics", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: src }) }], [src, {}]];
    if (c.ics_proxy) tries.unshift([c.ics_proxy.trim() + encodeURIComponent(src), {}]);
    let err;
    for (const [u, o] of tries) {
      try { const r = await fetch(u, { cache: "no-store", signal: AbortSignal.timeout(20000), ...o }); if (!r.ok) throw new Error("HTTP " + r.status); const text = await r.text();
        if (!text.includes("BEGIN:VCALENDAR")) throw new Error("Δεν είναι ημερολόγιο .ics"); memT = Date.now(); memText = text; memSrc = link; wr("wt_ics", { text, t: memT, source: "url", link }); return text }
      catch (e) { err = e }
    }
    if (saved && saved.source === "url" && (!saved.link || saved.link === link)) return saved.text; // offline: το τελευταίο αντίγραφο
    const e = new Error("Έλεγξε ότι έχεις σύνδεση και ότι ο σύνδεσμος στις Ρυθμίσεις → Ημερολόγιο είναι σωστός και δημόσιος.");
    e.cause = err; throw e;
  }

  // ---------- υπολογισμοί ----------
  function compute(c, year, text, all) {
    const tz = validTZ(c.timezone) ? c.timezone : browserTZ(), now = Date.now();
    const y0 = fromLocal(year, 1, 1, 0, 0, 0, tz), y1 = fromLocal(year + 1, 1, 1, 0, 0, 0, tz);
    const jobsCfg = all.jobs || {}, skip = (all.ignore_titles || []).map(norm).filter(Boolean), adh = +c.all_day_hours || 8;
    const chosen = {}; for (const [k, v] of Object.entries(all.assign || {})) chosen[norm(k)] = v;
    const shifts = [], pending = {};
    for (const ev of text ? parseEvents(text) : []) {
      const props = {}; for (const [k, p, v] of ev) (props[k] = props[k] || []).push([p, v]);
      if (!props.DTSTART || !props.SUMMARY) continue;
      const title = unescape(props.SUMMARY[0][1]).trim();
      if (!title || skip.some(k => norm(title).includes(k))) continue;
      if (((props.STATUS || [[{}, ""]])[0][1] || "").toUpperCase() === "CANCELLED") continue;
      let st, en, allday;
      try {
        const s0 = parseDt(props.DTSTART[0][1], props.DTSTART[0][0], tz); st = s0.ms; allday = s0.allday;
        if (props.DTEND) en = parseDt(props.DTEND[0][1], props.DTEND[0][0], tz).ms;
        else if (props.DURATION) { const m = props.DURATION[0][1].match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?/) || []; en = st + ((+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60) * 1000 }
        else en = st;
      } catch (e) { continue }
      const wall = ms => { const q = parts(ms, tz); return Date.UTC(q.y, q.m - 1, q.d, q.H, q.M, q.S) };
      let dur = wall(en) - wall(st), nd = 1; // διάρκεια όπως τη δείχνει το ημερολόγιο (και τη νύχτα αλλαγής ώρας)
      if (allday) { const a = parts(st, tz), b = parts(en, tz); nd = Math.max(1, Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / 86400000)); dur = adh * nd * 3600000 }
      let starts = [st];
      if (props.RRULE) {
        const ex = new Set();
        for (const [p, v] of props.EXDATE || []) for (const piece of v.split(",")) { try { ex.add(parseDt(piece, p, tz).ms) } catch (e) {} }
        starts = expand(st, props.RRULE[0][1], ex, y1, tz);
      }
      const picked = chosen[norm(title)]; let shop = null, jname, jcfg;
      if (picked === "") continue; // «δεν είναι δουλειά»
      if (picked && jobsCfg[picked.split("|")[0]]) { const i = picked.indexOf("|"); jname = i < 0 ? picked : picked.slice(0, i); shop = i < 0 ? "" : picked.slice(i + 1); jcfg = jobsCfg[jname] }
      else [jname, jcfg] = resolveJob(title, jobsCfg);
      if (!jcfg) { // παλιός τρόπος: τιμή/τύπος μέσα στον τίτλο
        const [name, rate, typ] = parseTitle(title, {});
        if (rate == null && typ == null) { // άγνωστο: δεν μετράει μέχρι να πει ο χρήστης τι είναι
          for (const s0 of starts) if (s0 >= y0 && s0 < y1) { const q = pending[title] = pending[title] || { title, count: 0, date: dayOf(s0, tz) }; q.count++ }
          continue;
        }
        jname = name; jcfg = { pay: "hourly", rate, type: typ };
      }
      const hours = dur / 3600000, place = props.LOCATION ? unescape(props.LOCATION[0][1]).split("\n")[0].split(",")[0].trim() : "";
      for (const s of starts) {
        if (s < y0 || s >= y1) continue;
        shifts.push({ name: jname, sub: title, jcfg, type: jcfg.type, start: s, hours, ndays: nd, pay: payFor(jcfg, hours, nd, dayOf(s, tz), title), venue: shop || venueOf(jcfg, title), place, done: s + dur <= now });
      }
    }
    for (const m of all.manual_shifts || []) { // με το χέρι
      const i = m.job.indexOf("|"), name = i < 0 ? m.job : m.job.slice(0, i), shop = i < 0 ? "" : m.job.slice(i + 1), jcfg = jobsCfg[name];
      const s0 = fromLocal(...m.date.split("-").map(Number), 0, 0, 0, tz);
      if (!jcfg || s0 < y0 || s0 >= y1) continue;
      const hours = jcfg.pay === "monthly" ? 0 : +(m.hours || adh);
      shifts.push({ name, sub: shop || "χειροκίνητο", jcfg, type: jcfg.type, start: s0, hours, ndays: 1, pay: payFor(jcfg, hours, 1, m.date, m.note), venue: shop || null, place: "", done: true, manual: true });
    }
    return { shifts, now, tz, pending: Object.values(pending).sort((a, b) => a.date < b.date ? -1 : 1) };
  }
  function summarize(c, year, text, all) {
    const { shifts, now, tz, pending } = compute(c, year, text, all);
    const jobs = {}, months = {}, places = {}, tot = { hours: 0, earned: 0, shifts: 0, days: new Set(), by_type: {} };
    const monthly = new Map(), dayEarn = {}, dayJobs = {}, firstDay = {}, payMonths = {}, calDays = {};
    const now0 = dayOf(now, tz), labelDay = now0 > `${year}-12-31` ? `${year}-12-31` : now0 < `${year}-01-01` ? `${year}-01-01` : now0; // η αμοιβή που ισχύει (ή ίσχυε τελευταία) εκείνη τη χρονιά
    const dset = s => { const d0 = dayOf(s.start, tz), o = new Set(); for (let i = 0; i < s.ndays; i++) o.add(addDays(d0, i)); return o };
    for (const s of shifts) if (!s.manual) (calDays[dayOf(s.start, tz)] = calDays[dayOf(s.start, tz)] || new Set()).add(s.name);
    for (const s of [...shifts].sort((a, b) => a.start - b.start)) {
      const j = jobs[s.name] = jobs[s.name] || { label: payLabel(s.jcfg, labelDay), type: s.type, hours: 0, earned: 0, shifts: 0, days: new Set(), upcoming: 0, subs: {}, tips: !!s.jcfg.tips };
      if (!s.done) { j.upcoming++; continue }
      const dates = dset(s), sp = parts(s.start, tz);
      for (const dd of dates) { dayEarn[dd] = (dayEarn[dd] || 0) + s.pay / dates.size; const l = dayJobs[dd] = dayJobs[dd] || []; if (!l.includes(s.name)) l.push(s.name) }
      if (s.jcfg.pay === "monthly" && s.venue) { const k = JSON.stringify([s.name, s.venue, sp.m]); if (!(k in firstDay)) firstDay[k] = dayOf(s.start, tz); monthly.set(k, [s.name, s.venue, sp.m]) }
      j.hours += s.hours; j.earned += s.pay; j.shifts++; dates.forEach(d => j.days.add(d));
      const pk = `${sp.y}-${p2(sp.m)}`, pm = payMonths[pk] = payMonths[pk] || {}; pm[s.name] = (pm[s.name] || 0) + s.pay;
      const sb = j.subs[s.sub] = j.subs[s.sub] || { days: new Set(), shifts: 0, earned: 0 }; dates.forEach(d => sb.days.add(d)); sb.shifts++; sb.earned += s.pay;
      tot.hours += s.hours; tot.earned += s.pay; tot.shifts++; dates.forEach(d => tot.days.add(d));
      const by = tot.by_type[s.type || "unknown"] = tot.by_type[s.type || "unknown"] || { hours: 0, earned: 0 }; by.hours += s.hours; by.earned += s.pay;
      const m = months[sp.m] = months[sp.m] || { hours: 0, earned: 0, days: new Set() }; m.hours += s.hours; m.earned += s.pay; dates.forEach(d => m.days.add(d));
      if (s.place) { const pl = places[s.place] = places[s.place] || { hours: 0, shifts: 0, days: new Set() }; pl.hours += s.hours; pl.shifts++; dates.forEach(d => pl.days.add(d)) }
    }
    for (const [k, [name, venue, mo]] of monthly) {
      const j = jobs[name], amt = payAt(all.jobs[name], firstDay[k]) || 0;
      j.earned += amt; tot.earned += amt; dayEarn[firstDay[k]] += amt;
      const pk = `${year}-${p2(mo)}`, pm = payMonths[pk] = payMonths[pk] || {}; pm[name] = (pm[name] || 0) + amt;
      (j.subs[venue] = j.subs[venue] || { days: new Set(), shifts: 0, earned: 0 }).earned += amt;
      const ty = all.jobs[name].type || "unknown", by = tot.by_type[ty] = tot.by_type[ty] || { hours: 0, earned: 0 }; by.earned += amt;
      (months[mo] = months[mo] || { hours: 0, earned: 0, days: new Set() }).earned += amt;
    }
    for (const j of Object.values(jobs)) { j.days = j.days.size; for (const sb of Object.values(j.subs)) sb.days = sb.days.size }
    for (const m of Object.values(months)) m.days = m.days.size;
    for (const p of Object.values(places)) p.days = p.days.size;
    tot.days = tot.days.size;
    const pn = parts(now, tz), cal = {}; for (const [k, v] of Object.entries(calDays)) cal[k] = [...v].sort();
    return { year, updated: `${dateStr(pn)}T${p2(pn.H)}:${p2(pn.M)}:${p2(pn.S)}`, jobs, months, total: tot, places, pending, day_earn: dayEarn, day_jobs: dayJobs, pay_months: payMonths, cal_days: cal };
  }

  // ---------- ραντεβού που πληρώνονται ----------
  function hash(s) { let a = 0xdeadbeef, b = 0x41c6ce57; for (const c of s) { const n = c.codePointAt(0); a = Math.imul(a ^ n, 2654435761); b = Math.imul(b ^ n, 1597334677) } a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909); b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909); return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36) }
  // Το id βγαίνει από το ραντεβού και όχι από τη μέρα του: αν μετακινηθεί μένει το ίδιο έξοδο, αν σβηστεί φεύγει, και αν πληρώθηκε δεν ξαναβγαίνει
  function calPlans(d, text, tz, now = Date.now()) {
    const ignored = new Set((d.ignore_titles || []).map(norm)), list = (d.cal_words || []).map(x => ({ ...x, k: norm(x.w) })).filter(x => x.k && ignored.has(x.k)).sort((a, b) => b.k.length - a.k.length);
    if (!text || !list.length) return [];
    const today = dayOf(now, tz), last = addDays(today, 60), limit = now + 61 * 86400000, out = [], evs = [], moved = {};
    for (const ev of parseEvents(text)) { const p = {}; for (const [k, a, v] of ev) (p[k] = p[k] || []).push([a, v]); if (!p.DTSTART || !p.SUMMARY) continue;
      const title = unescape(p.SUMMARY[0][1]).trim(), uid = p.UID ? p.UID[0][1] : title + p.DTSTART[0][1];
      try { const st = parseDt(p.DTSTART[0][1], p.DTSTART[0][0], tz).ms, rec = p["RECURRENCE-ID"] ? parseDt(p["RECURRENCE-ID"][0][1], p["RECURRENCE-ID"][0][0], tz).ms : null; if (rec != null) (moved[uid] = moved[uid] || new Set()).add(rec); evs.push({ p, title, uid, st, rec }) } catch (e) {} }
    for (const { p, title, uid, st, rec } of evs) {
      const w = list.find(x => norm(title).includes(x.k)); if (!w || ((p.STATUS || [[0, ""]])[0][1] || "").toUpperCase() === "CANCELLED") continue;
      let occ = [[st, rec]];
      if (p.RRULE && rec == null) { const ex = new Set(moved[uid] || []); for (const [a, v] of p.EXDATE || []) for (const x of v.split(",")) { try { ex.add(parseDt(x, a, tz).ms) } catch (e) {} }
        occ = expand(st, p.RRULE[0][1], ex, limit, tz).map(s => [s, s === st ? null : s]); const next = occ.findIndex(o => dayOf(o[0], tz) > today); if (next >= 0) occ = occ.slice(0, next + 1) } // από τα επόμενα μόνο το πιο κοντινό
      for (const [s, orig] of occ) { const date = dayOf(s, tz); if (date < w.since || date > last) continue;
        const id = "c" + hash(uid) + (orig == null ? "" : dayOf(orig, tz).split("-").join("")), c = (d.cal_state || {})[id] || {}; if (c.done) continue;
        out.push({ id, name: title.slice(0, 200), amount: w.amount, cat: w.cat, pay: w.pay, snooze: "", reimb_job: "", ...c, date, cal: true }) }
    }
    return out;
  }

  // ---------- επαναλαμβανόμενα έξοδα ----------
  function dueAt(start, every, n) { // η n-οστή χρέωση· στις 31 ενός μικρότερου μήνα γίνεται η τελευταία του
    if (every === "week") return addDays(start, 7 * n);
    const [y, m, d] = start.split("-").map(Number), mm = m - 1 + (every === "year" ? 12 : 1) * n, yy = y + Math.floor(mm / 12), mo = mm % 12;
    return `${yy}-${p2(mo + 1)}-${p2(Math.min(d, new Date(Date.UTC(yy, mo + 1, 0)).getUTCDate()))}`;
  }
  function nextDue(start, every, from) { // η πρώτη χρέωση από τη μέρα from και μετά
    for (let n = 0; n < 6000; n++) { const d = dueAt(start, every, n); if (d >= from) return d }
    return "";
  }

  // ---------- ενέργειες (ό,τι έκανε το apply_ops) ----------
  const words = v => (v || []).map(x => String(x).trim().slice(0, 60)).filter(w => norm(w));
  const T = (v, n) => String(v ?? "").slice(0, n), N2 = v => Math.round(parseFloat(v) * 100) / 100, F = v => parseFloat(v || 0) || 0;
  const byKey = (...ks) => (a, b) => { for (const k of ks) if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1; return 0 };
  function cleanJobs(jobs) {
    const out = {};
    for (const [name0, j] of Object.entries(jobs)) {
      const name = String(name0).split("|").join(" ").trim().slice(0, 60); if (!name) continue;
      const pay = ["hourly", "flat", "flat_scaled", "monthly"].includes(j.pay) ? j.pay : "hourly";
      const c = { match: words(j.match), pay, type: j.type === "cash" ? "cash" : "ensima", tips: !!j.tips, reimburse: !!j.reimburse };
      c[pay === "hourly" ? "rate" : "amount"] = F(j[pay === "hourly" ? "rate" : "amount"]);
      if (pay === "flat_scaled") c.base_hours = F(j.base_hours) || 8;
      const ch = (Array.isArray(j.changes) ? j.changes : []).filter(x => x && /^\d{4}-\d\d-\d\d$/.test(x.from)).map(x => ({ from: x.from, value: F(x.value) })).sort(byKey("from")).slice(0, 30);
      if (ch.length) c.changes = ch;
      const mins = (pay === "hourly" && Array.isArray(j.mins) ? j.mins : []).filter(x => x && norm(x.w || "")).map(x => ({ w: T(x.w, 60).trim(), h: Math.min(24, F(x.h)) })).filter(x => x.h > 0).slice(0, 10);
      if (mins.length) c.mins = mins;
      const pd = j.payday; // πότε περίπου πληρώνεται· since: από πότε ρωτάμε, για να μη βγουν μαζεμένοι οι παλιοί μήνες
      if (pd && ["w1", "w2", "mid", "w3", "end", "same", "day"].includes(pd.k) && /^\d{4}-\d\d-\d\d$/.test(pd.since)) c.payday = { k: pd.k, since: pd.since, ...(pd.k === "day" ? { day: Math.min(31, Math.max(1, Math.round(F(pd.day)) || 1)) } : {}) };
      const venues = {}; for (const [v, w] of Object.entries(j.venues || {})) if (String(v).trim()) venues[String(v).split("|").join(" ").trim().slice(0, 60)] = words(w);
      if (Object.keys(venues).length) c.venues = venues;
      out[name] = c;
    }
    return out;
  }
  const upsert = (list, x, sortKeys) => { const r = [...(list || []).filter(y => y.id !== x.id), x]; return sortKeys ? r.sort(byKey(...sortKeys)) : r };
  const splitJob = v => { const i = v.indexOf("|"); return i < 0 ? [v, "", ""] : [v.slice(0, i), "|", v.slice(i + 1)] };
  // ό,τι σβήνεται μένει στο d.trash για το ιστορικό συναλλαγών, και φεύγει από εκεί όταν ξαναγραφτεί (επαναφορά ή αναίρεση)
  const TRASH = { expense: "expenses", tip: "tips", money: "money", pay: "pays", transfer: "transfers", dep: "deposits", pot: "pots", debt: "debts" };
  const bin = (d, k, e, at, jar) => { d.trash = [{ k, at: T(at, 16), e, ...(jar ? { jar } : {}) }, ...(d.trash || []).filter(x => x.k !== k || x.e.id !== e.id)].slice(0, 500) }; // shortcut: οι 500 τελευταίες διαγραφές, αν δεν φτάνουν θέλει δικό του χώρο
  function keepTrash(d, op, live) { // live: τα έξοδα και τα tips του applyOps, που γράφονται στο d μόνο στο τέλος
    const [, act, k] = /^(put|del)_([a-z]+)$/.exec(op.op) || [], list = Object.hasOwn(TRASH, k || "") && TRASH[k]; if (!list) return;
    if (act === "put") { const id = String(op.e.id); if ((d.trash || []).some(x => x.k === k && x.e.id === id)) d.trash = d.trash.filter(x => x.k !== k || x.e.id !== id); return }
    const old = live && live[k] ? live[k][op.id] : (d[list] || []).find(x => x.id === op.id);
    if (old && !op.undo) bin(d, k, old, op.at);
  }
  function applyOps(d, ops) {
    const ex = {}; d.expenses.forEach(e => ex[e.id] = e);
    const tips = {}; (d.tips = d.tips || []).forEach(e => tips[e.id] = e);
    const acc = v => v === "cash" || v === "card" ? v : "";
    for (const op of ops) {
      const t = op.op, e = op.e;
      keepTrash(d, op, { expense: ex, tip: tips });
      if (t === "put_expense") ex[e.id] = { id: T(e.id, 40), date: T(e.date, 10), amount: N2(e.amount), cat: T(e.cat || "other", 40), note: T(e.note, 200), pay: ["card", "cash", "iris"].includes(e.pay) ? e.pay : "", time: T(e.time, 5), reimb_job: T(e.reimb_job, 60), ...(e.why ? { why: T(e.why, 20) } : {}) };
      else if (t === "del_expense") delete ex[op.id];
      else if (t === "put_tip") tips[e.id] = { id: T(e.id, 40), date: T(e.date, 10), job: T(e.job, 60), amount: N2(e.amount) };
      else if (t === "del_tip") delete tips[op.id];
      else if (t === "assign") { const a = d.assign = d.assign || {}; if (op.job == null) delete a[String(op.title)]; else a[String(op.title)] = String(op.job).slice(0, 100) }
      else if (t === "set_jobs") {
        d.jobs = cleanJobs(op.jobs); d.ignore_titles = words(op.ignore);
        const ren = op.renames || {}, vren = op.venue_renames || {};
        Object.values(tips).forEach(x => x.job = ren[x.job] ?? x.job);
        const a = d.assign || {};
        for (const [title, v0] of Object.entries(a)) { const [job, sep, shop] = splitJob(vren[v0] ?? v0); a[title] = (ren[job] ?? job) + sep + shop }
        for (const m of d.manual_shifts || []) { const [job, sep, shop] = splitJob(vren[m.job] ?? m.job); m.job = (ren[job] ?? job) + sep + shop }
        for (const m of d.pays || []) { m.job = ren[m.job] ?? m.job; m.id = m.job + "|" + m.month }
        for (const [id, v] of Object.entries(d.paychecks || {})) { const [job, , month] = splitJob(id); if (ren[job]) { delete d.paychecks[id]; d.paychecks[ren[job] + "|" + month] = v } }
        for (const { k, e: x } of d.trash || []) { if (x.job) x.job = ren[x.job] ?? x.job; if (k === "pay") x.id = x.job + "|" + x.month; if (x.reimb_job) x.reimb_job = ren[x.reimb_job] ?? x.reimb_job }
        Object.values(ex).forEach(x => { if (x.reimb_job) x.reimb_job = ren[x.reimb_job] ?? x.reimb_job });
      }
      else if (t === "put_manual_shift") { const day = T(e.date, 10); if (!/^\d{4}-\d\d-\d\d$/.test(day)) throw new Error("Άκυρη ημερομηνία"); d.manual_shifts = upsert(d.manual_shifts, { id: T(e.id, 40), date: day, job: T(e.job, 100), hours: Math.min(24, Math.max(0, F(e.hours))), note: T(e.note, 200) }, ["date", "id"]) }
      else if (t === "del_manual_shift") d.manual_shifts = (d.manual_shifts || []).filter(x => x.id !== op.id);
      else if (t === "set_categories") d.categories = op.cats.map(c => ({ id: T(c.id, 40), name: T(c.name, 40), color: T(c.color, 9), ...(c.parent ? { parent: T(c.parent, 40) } : {}) }));
      else if (t === "checkin") d.checkins = [...new Set([...(d.checkins || []), T(op.date, 10)])].sort();
      else if (t === "put_mark" || t === "del_mark") { const day = T(op.date, 10), rest = (d.marks || []).filter(m => m.date !== day), at = T(op.at, 16); d.marks = t === "put_mark" ? [...rest, { date: day, ...(at ? { at } : {}) }].sort(byKey("date", "date")) : rest }
      else if (t === "put_money") { const m = { id: T(e.id, 40), date: T(e.date, 10), acc: e.acc === "card" ? "card" : "cash", amount: N2(e.amount), kind: ["set", "in", "out", "borrow", "repay", "income"].includes(e.kind) ? e.kind : "in", note: T(e.note, 200) }; if (m.kind === "income") m.src = T(e.src, 40); d.money = upsert(d.money, m, ["date", "id"]) }
      else if (t === "del_money") d.money = (d.money || []).filter(x => x.id !== op.id);
      else if (t === "put_jar") { const j = { id: T(e.id, 40), name: T(e.name, 60), target: Math.max(0, N2(F(e.target))), cash: Math.max(0, N2(F(e.cash))), card: Math.max(0, N2(F(e.card))), emergency: !!e.emergency, taken: T(e.taken, 10) }; const old = (d.jars || []).some(x => x.id === j.id); d.jars = (d.jars || []).map(x => x.id === j.id ? j : x).concat(old ? [] : [j]) }
      else if (t === "del_jar") { const j = (d.jars || []).find(x => x.id === op.id); if (j && !op.bought) (d.deposits || []).filter(x => x.jar === j.id).forEach(x => bin(d, "dep", x, op.at, j.name)); d.jars = (d.jars || []).filter(x => x.id !== op.id); if (!op.bought) d.deposits = (d.deposits || []).filter(x => x.jar !== op.id) } // αν αγοράστηκε, το ότι τα είχες μαζέψει μένει στο ιστορικό
      else if (t === "put_dep" || t === "del_dep") { // κάθε προσθήκη ή ανάληψη αλλάζει το υπόλοιπο του στόχου κατά τη διαφορά, ώστε δύο συσκευές να μη σβήνουν η μία την άλλη
        const id = t === "put_dep" ? T(e.id, 40) : op.id, old = (d.deposits || []).find(x => x.id === id);
        const n = t === "put_dep" ? { id, jar: T(e.jar, 40), date: T(e.date, 10), acc: e.acc === "card" ? "card" : "cash", amount: N2(F(e.amount)) } : null;
        const move = (x, sign) => { if (x) d.jars = (d.jars || []).map(j => j.id === x.jar ? { ...j, [x.acc]: N2(j[x.acc] + sign * x.amount), ...(sign > 0 && x.amount < 0 ? { taken: x.date } : {}) } : j) };
        move(old, -1); move(n, 1);
        d.deposits = (d.deposits || []).filter(x => x.id !== id).concat(n ? [n] : []).sort(byKey("date", "id"));
      }
      else if (t === "put_pot") d.pots = upsert(d.pots, { id: T(e.id, 40), date: T(e.date, 10), pot: e.pot === "invest" ? "invest" : "aside", acc: e.acc === "card" || e.acc === "cash" ? e.acc : "", amount: N2(F(e.amount)), ...(e.old ? { old: true } : {}) }, ["date", "id"]);
      else if (t === "del_pot") d.pots = (d.pots || []).filter(x => x.id !== op.id);
      else if (t === "put_pay") d.pays = upsert(d.pays, { id: T(e.id, 100), job: T(e.job, 60), month: T(e.month, 7), expected: N2(F(e.expected)), amount: N2(e.amount), acc: e.acc === "card" ? "card" : "cash", date: T(e.date, 10), wallet: e.wallet !== false, note: T(e.note, 200) }, ["month", "job"]);
      else if (t === "pay_no") (d.paychecks = d.paychecks || {})[T(op.id, 100)] = { n: op.n === 1 ? 1 : 2, next: T(op.next, 10) }; // «όχι ακόμα»: η πρώτη φορά ξαναρωτά, η δεύτερη σωπαίνει
      else if (t === "del_pay") d.pays = (d.pays || []).filter(x => x.id !== op.id);
      else if (t === "put_quick") d.quick = upsert(d.quick, { id: T(e.id, 100), name: T(e.name, 40), amount: N2(F(e.amount)), cat: T(e.cat || "other", 40), pay: ["card", "cash", "iris"].includes(e.pay) ? e.pay : "cash", hidden: !!e.hidden });
      else if (t === "del_quick") d.quick = (d.quick || []).filter(x => x.id !== op.id);
      else if (t === "put_rec") {
        if (![e.start, e.next].every(x => /^\d{4}-\d\d-\d\d$/.test(x))) throw new Error("Άκυρη ημερομηνία");
        d.recurring = upsert(d.recurring, { id: T(e.id, 20), name: T(e.name, 60), amount: Math.max(0, N2(F(e.amount))), cat: T(e.cat || "other", 40), pay: ["card", "cash", "iris"].includes(e.pay) ? e.pay : "card",
          every: ["week", "month", "year"].includes(e.every) ? e.every : "month", start: e.start, next: e.next, last: T(e.last, 10), stopped: !!e.stopped });
      }
      else if (t === "put_plan") { // έξοδο που θα γίνει: δεν μετράει πουθενά μέχρι να πεις ότι πληρώθηκε
        if (!/^\d{4}-\d\d-\d\d$/.test(e.date)) throw new Error("Άκυρη ημερομηνία");
        d.planned = upsert(d.planned, { id: T(e.id, 30), name: T(e.name, 200), amount: Math.max(0, N2(F(e.amount))), cat: T(e.cat || "other", 40), pay: ["card", "cash", "iris"].includes(e.pay) ? e.pay : "card", date: e.date, snooze: T(e.snooze, 10), reimb_job: T(e.reimb_job, 60) }, ["date", "id"]);
      }
      else if (t === "hide_note" || t === "show_note") { // ειδοποιήσεις που έδιωξες, σε όλες τις συσκευές
        const h = { ...(d.hidden || {}) }; for (const id of (op.ids || []).slice(0, 200)) if (t === "hide_note") h[T(id, 160)] = T(op.date, 10); else delete h[T(id, 160)];
        d.hidden = Object.fromEntries(Object.entries(h).sort((a, b) => a[1] < b[1] ? 1 : a[1] > b[1] ? -1 : a[0] < b[0] ? -1 : 1).slice(0, 400));
      }
      else if (t === "put_calw") d.cal_words = [...(d.cal_words || []).filter(x => x.w !== T(e.w, 60)), { w: T(e.w, 60), amount: Math.max(0, N2(F(e.amount))), cat: T(e.cat || "other", 40), pay: ["card", "cash", "iris"].includes(e.pay) ? e.pay : "cash", since: T(e.since, 10) }].sort(byKey("w")); // λέξη ημερολογίου που γίνεται έξοδο
      else if (t === "del_calw") d.cal_words = (d.cal_words || []).filter(x => x.w !== op.w);
      else if (t === "cal_set") { // ό,τι άλλαξες σε ένα ραντεβού. Το ίδιο το ραντεβού δεν αποθηκεύεται, βγαίνει κάθε φορά από το ημερολόγιο
        const v = op.v || {}, n = {}; if ("done" in v) n.done = !!v.done; if ("snooze" in v) n.snooze = T(v.snooze, 10); if ("amount" in v) n.amount = Math.max(0, N2(F(v.amount)));
        for (const [k, l] of [["cat", 40], ["name", 200], ["reimb_job", 60]]) if (k in v) n[k] = T(v[k], l); if (["card", "cash", "iris"].includes(v.pay)) n.pay = v.pay;
        const id = T(op.id, 30); d.cal_state = { ...(d.cal_state || {}), [id]: { ...((d.cal_state || {})[id] || {}), ...n } };
        if (d.planned) d.planned = d.planned.filter(x => x.id !== id || !n.done).map(x => x.id === id ? { ...x, ...n } : x);
      }
      else if (t === "del_plan") d.planned = (d.planned || []).filter(x => x.id !== op.id);
      else if (t === "del_rec") d.recurring = (d.recurring || []).filter(x => x.id !== op.id);
      else if (t === "rec_charge") { // μπαίνει μία φορά: αν σβήσεις τη χρέωση δεν ξαναγράφεται, γιατί το next έχει ήδη προχωρήσει
        const r = (d.recurring || []).find(x => x.id === op.id);
        if (r && !r.stopped && r.next === op.date) {
          const id = `rec:${r.id}:${r.next}`;
          ex[id] = { id, date: r.next, amount: r.amount, cat: r.cat, note: r.name, pay: r.pay, time: "", reimb_job: "" };
          d.recurring = d.recurring.map(x => x === r ? { ...r, last: r.next, next: nextDue(r.start, r.every, addDays(r.next, 1)) } : x);
        }
      }
      else if (t === "set_cfg") { d.cfg = d.cfg || {}; for (const k of ["ics_url", "all_day_hours", "timezone"]) if (op.cfg && op.cfg[k] !== undefined) d.cfg[k] = op.cfg[k] }
      else if (t === "put_debt") { const q = { id: T(e.id, 40), who: T(e.who, 60), total: Math.max(0, N2(e.total)), date: T(e.date, 10), into: acc(e.into), pays: (e.pays || []).slice(0, 500).map(x => ({ id: T(x.id, 40), date: T(x.date, 10), amount: N2(x.amount), acc: acc(x.acc) })) }; const old = (d.debts || []).some(x => x.id === q.id); d.debts = (d.debts || []).map(x => x.id === q.id ? q : x).concat(old ? [] : [q]) }
      else if (t === "del_debt") d.debts = (d.debts || []).filter(x => x.id !== op.id);
      else if (t === "put_transfer") d.transfers = upsert(d.transfers, { id: T(e.id, 40), date: T(e.date, 10), amount: Math.abs(N2(e.amount)), src: e.src === "card" ? "card" : "cash" }, ["date", "id"]);
      else if (t === "del_transfer") d.transfers = (d.transfers || []).filter(y => y.id !== op.id);
      else if (t === "set_sources") d.sources = op.list.map(x => String(x).trim().slice(0, 40)).filter(Boolean).slice(0, 30);
      else if (t === "set_goals") d.goals[T(op.month, 10)] = op.goals;
    }
    d.expenses = Object.values(ex).sort(byKey("date", "id")); d.tips = Object.values(tips).sort(byKey("date", "id"));
    return d;
  }

  // ---------- συγχρονισμός ----------
  // wt_sync = { code, cursor, base, pend, flight }: base είναι ό,τι έχει επιβεβαιώσει το cloud, pend οι δικές μας αλλαγές που δεν ανέβηκαν.
  // Όλες οι συσκευές εφαρμόζουν τις ίδιες αλλαγές με την ίδια σειρά, άρα καταλήγουν στα ίδια δεδομένα και δεν χάνεται εγγραφή.
  const emptyDb = () => ({ categories: DEFAULT_CATS.map(([id, name, color]) => ({ id, name, color })), expenses: [], goals: {}, tips: [] });
  const syncState = () => rd("wt_sync", null);
  const RULES = 12; // αυξάνεται όταν το applyOps μαθαίνει νέα πεδία: οι συσκευές ξαναδιαβάζουν όλο το ιστορικό, γιατί η παλιά έκδοση τα είχε πετάξει
  function enqueue(ops) { const st = syncState(); if (st) { st.pend.push(...ops); wr("wt_sync", st) } }
  function applyAll(d, ops) { for (const op of ops) { try { if (op.op === "restore") d = clone(op.db); else applyOps(d, [op]) } catch (e) { console.warn("sync op", op && op.op, e) } } return d }
  const te = new TextEncoder(), td = new TextDecoder(), A32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const b64 = u => { let s = ""; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode(...u.subarray(i, i + 8192)); return btoa(s) };
  const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const newCode = () => [...crypto.getRandomValues(new Uint8Array(26))].map(x => A32[x & 31]).join(""); // 130 bit: δεν μαντεύεται
  function readCode(s) { s = String(s).toUpperCase().replace(/^\s*BUCKME:/, "").replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1"); return s.length === 26 && [...s].every(c => A32.includes(c)) ? s : "" }
  async function keys(code) { // από τον κωδικό βγαίνουν δύο άσχετα κλειδιά: ένα για την πόρτα του cloud και ένα για την κρυπτογράφηση, που δεν στέλνεται ποτέ
    const base = await crypto.subtle.importKey("raw", te.encode(code), "HKDF", false, ["deriveBits", "deriveKey"]), h = info => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: te.encode(info) });
    const door = new Uint8Array(await crypto.subtle.deriveBits(h("buckme door"), base, 256));
    return { door: [...door].map(x => x.toString(16).padStart(2, "0")).join(""), aes: await crypto.subtle.deriveKey(h("buckme data"), base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]) };
  }
  async function seal(k, id, ops) { const iv = crypto.getRandomValues(new Uint8Array(12)), c = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: te.encode(id) }, k.aes, te.encode(JSON.stringify(ops)))), o = new Uint8Array(12 + c.length); o.set(iv); o.set(c, 12); return b64(o) }
  async function open(k, id, body) { const u = unb64(body); return JSON.parse(td.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: u.subarray(0, 12), additionalData: te.encode(id) }, k.aes, u.subarray(12)))) }
  async function call(k, body) {
    const r = await fetch(CLOUD + "/sync", { method: "POST", cache: "no-store", signal: AbortSignal.timeout(20000), headers: { "content-type": "application/json", authorization: "Bearer " + k.door }, body: JSON.stringify(body) });
    if (!r.ok) { const e = new Error(r.status === 404 ? "missing" : r.status === 507 ? "full" : "HTTP " + r.status); throw e }
    return r.json();
  }
  // μία διαδρομή: στέλνει ό,τι περιμένει και παίρνει ό,τι νέο υπάρχει. Επιστρέφει true αν άλλαξαν τα δεδομένα από άλλη συσκευή
  async function round(create) {
    let st = syncState(); if (!st) return false;
    const k = await keys(st.code); let foreign = false;
    for (let g = 0; g < 200; g++) {
      st = syncState(); if (!st) return foreign;
      if (st.rules !== RULES) { Object.assign(st, { rules: RULES, base: emptyDb(), cursor: 0, fresh: true }); foreign = true; wr("wt_sync", st) }
      if (!st.flight && st.pend.length) { // μεγάλες ουρές φεύγουν σε κομμάτια
        let n = 0, size = 0; while (n < st.pend.length && n < 500) { size += JSON.stringify(st.pend[n]).length * 2; if (n && size > 600000) break; n++ }
        st.flight = { id: crypto.randomUUID(), n }; wr("wt_sync", st);
      }
      const fl = st.flight, code = st.code, since = st.cursor;
      const res = await call(k, { since, create: !!create, push: fl ? { id: fl.id, body: await seal(k, fl.id, st.pend.slice(0, fl.n)) } : null });
      const rows = []; for (const r of res.rows) { let ops = null; try { ops = await open(k, r.id, r.body) } catch (e) { console.warn("sync row", r.seq) } rows.push({ ...r, ops: ops || [] }) }
      // από εδώ και κάτω δεν υπάρχει await: ό,τι έγραψε στο μεταξύ ο χρήστης είναι ήδη στο pend
      st = syncState(); if (!st || st.code !== code || st.cursor !== since) return foreign;
      for (const r of rows) {
        const mine = st.flight && r.id === st.flight.id;
        if (!mine) { if (!st.fresh && r.ops.some(o => o.op === "restore")) keepCopy(); if (r.ops.length) foreign = true }
        st.base = applyAll(st.base, r.ops); st.cursor = r.seq;
        if (mine) { st.pend = st.pend.slice(st.flight.n); st.flight = null }
      }
      const db = applyAll(clone(st.base), st.pend);
      st.ok = Date.now(); if (!res.more && !st.pend.length) delete st.fresh; wr("wt_sync", st);
      if (res.more) continue; // μισό ιστορικό δεν γράφεται στα δεδομένα
      saveData(db);
      if (db.cfg) wr("wt_cfg", Object.assign(rd("wt_cfg", {}), db.cfg));
      if (!res.more && !st.pend.length) return foreign;
    }
    return foreign;
  }
  let running = null;
  function cloudSync(create) { // μία τη φορά, και ανάμεσα σε ανοιχτές καρτέλες
    if (running) return running;
    const go = () => navigator.locks ? navigator.locks.request("wt_sync", () => round(create)) : round(create);
    return running = go().finally(() => { running = null });
  }
  // ειδοποιήσεις στο κινητό: στέλνονται μόνο ώρες, όχι κείμενα (cloud/worker.js)
  async function push(token, body) { const r = await fetch(CLOUD + "/push", { method: "POST", signal: AbortSignal.timeout(20000), headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: JSON.stringify(body) }); const j = await r.json().catch(() => ({})); if (!r.ok || j.ok === false) throw new Error("HTTP " + (j.status || r.status)); return j }
  // αγορές από το Wallet: το μυστικό διαβάζει, η διεύθυνση που βγαίνει από αυτό μόνο προσθέτει (cloud/worker.js)
  const sha = async s => new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(s))), ub = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
  const wAddress = async secret => [...await sha("buckme wallet address " + secret)].map(x => x.toString(16).padStart(2, "0")).join("").slice(0, 32);
  const wallet = {
    address: async secret => WALLET + "/w/" + await wAddress(secret),
    async call(secret, body) { const r = await fetch(WALLET + "/wallet", { method: "POST", cache: "no-store", signal: AbortSignal.timeout(20000), headers: { "content-type": "application/json", authorization: "Bearer " + secret }, body: JSON.stringify(body) }); if (!r.ok) throw new Error(r.status === 404 ? "missing" : "HTTP " + r.status); return r.json() },
    async read(secret) {
      const { rows } = await wallet.call(secret, {}); if (!rows.length) return [];
      const key = await crypto.subtle.importKey("raw", await sha("buckme wallet key " + await wAddress(secret)), "AES-GCM", false, ["decrypt"]), out = [];
      for (const r of rows) { const [iv, d] = r.body.split(".").map(ub); try { out.push({ id: r.id, ...JSON.parse(td.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: te.encode(r.id) }, key, d))) }) } catch (e) { console.warn("wallet row", r.id) } }
      return out;
    }
  };
  const keepCopy = () => { try { localStorage.setItem("wt_before_sync", exportAll()) } catch (e) {} };
  const syncedCfg = () => { const c = rd("wt_cfg", {}), o = {}; for (const k of ["ics_url", "all_day_hours", "timezone"]) if (c[k] !== undefined) o[k] = c[k]; return o };
  const everything = () => [{ op: "restore", db: { ...clone(loadData()), cfg: syncedCfg() } }];
  async function startSync() { // πρώτη συσκευή
    wr("wt_sync", { code: newCode(), cursor: 0, base: emptyDb(), pend: everything(), flight: null, fresh: true, rules: RULES });
    try { await cloudSync(true) } catch (e) { localStorage.removeItem("wt_sync"); throw e }
  }
  async function checkCode(code) { await call(await keys(code), { since: 1e9 }) } // υπάρχει τέτοιος κωδικός;
  async function joinSync(code, keepMine) { // επόμενη συσκευή: κρατά τα δεδομένα της άλλης ή, αν το διαλέξει, βάζει τα δικά της παντού
    keepCopy(); const mine = everything();
    wr("wt_sync", { code, cursor: 0, base: emptyDb(), pend: keepMine ? mine : [], flight: null, fresh: true, rules: RULES });
    try { await cloudSync() } catch (e) { localStorage.removeItem("wt_sync"); if (syncState() === null) saveData(mine[0].db); throw e }
  }
  const stopSync = () => localStorage.removeItem("wt_sync");
  async function wipeSync() { const st = syncState(); if (!st) return; await call(await keys(st.code), { wipe: true }); stopSync() }

  // ---------- «API» ----------
  async function state(year, refresh) {
    const c = cfg(), d = loadData(), tz = validTZ(c.timezone) ? c.timezone : browserTZ();
    year = year || parts(Date.now(), tz).y;
    const all = { jobs: d.jobs || {}, ignore_titles: d.ignore_titles || [], assign: d.assign || {}, manual_shifts: d.manual_shifts || [] };
    const options = []; for (const [n, j] of Object.entries(all.jobs)) { const v = Object.keys(j.venues || {}); options.push(...(v.length ? v.map(x => `${n}|${x}`) : [n])) }
    let work, text = null, icsError = "";
    try { text = await fetchIcs(c, refresh) } catch (e) { icsError = e.message } // χωρίς ημερολόγιο μετράνε κανονικά οι μέρες που μπήκαν με το χέρι
    try { work = summarize(c, year, text || "", all); work.no_ics = text == null && !icsError; if (icsError) work.ics_error = icsError }
    catch (e) { work = { error: e.message } }
    const ty = parts(Date.now(), tz).y, payAll = {}; // ο Δεκέμβρης πληρώνεται τον Γενάρη: οι πληρωμές θέλουν πάντα και την προηγούμενη χρονιά
    for (const y of [ty - 1, ty]) { try { Object.assign(payAll, (y === year && work.pay_months ? work : summarize(c, y, text || "", all)).pay_months) } catch (e) {} }
    const J = all.jobs;
    return { categories: d.categories, expenses: d.expenses, goals: d.goals, work, tips: d.tips || [], assign: all.assign, job_options: options, checkins: d.checkins || [], marks: d.marks || [], money: d.money || [], jars: d.jars || [], transfers: d.transfers || [], sources: d.sources, debts: d.debts || [], quick: d.quick || [], pays: d.pays || [], manual_shifts: all.manual_shifts, recurring: d.recurring || [], planned: [...(d.planned || []), ...calPlans(d, text, tz)].sort(byKey("date", "id")), cal_words: d.cal_words || [], deposits: d.deposits || [], pots: d.pots || [], hidden: d.hidden || {}, trash: d.trash || [], paychecks: d.paychecks || {}, pay_all: payAll,
      reimb_jobs: Object.keys(J).filter(n => J[n].reimburse), jobs: J, ignore_titles: all.ignore_titles, tip_jobs: Object.keys(J).filter(n => J[n].tips) };
  }
  async function api(path, body) {
    const u = new URL(path, location.href);
    if (u.pathname.endsWith("/api/sync")) { const ops = (body && body.ops) || []; saveData(applyOps(loadData(), ops)); enqueue(ops); return state(); }
    if (u.pathname.endsWith("/api/state")) return state(+u.searchParams.get("year") || 0, u.searchParams.has("refresh"));
    throw new Error("not found");
  }
  const exportAll = () => JSON.stringify({ app: "worktracker", v: 1, db: loadData(), cfg: rd("wt_cfg", {}) });
  function importAll(text) {
    const o = JSON.parse(text); if (!o || o.app !== "worktracker" || !o.db || !Array.isArray(o.db.expenses)) throw new Error("Δεν είναι αρχείο αντιγράφου του WorkTracker");
    const { start_date, ...c } = o.cfg || {}; // παλιά αντίγραφα είχαν όριο έναρξης, δεν υπάρχει πια
    wr("wt_db", o.db); wr("wt_cfg", c); enqueue(everything());
  }
  return { api, applyOps, keepTrash, nextDue, payAt, push, wallet, sync: { state: syncState, run: cloudSync, start: startSync, check: checkCode, join: joinSync, stop: stopSync, wipe: wipeSync, readCode }, cfg, setCfg, setIcs, exportAll, importAll, _t: { norm, parseTitle, expand, parseEvents, parseDt, fromLocal, parts, summarize, applyOps, resolveJob, calPlans } };
})();
