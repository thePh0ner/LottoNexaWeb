'use strict';
// LottoNexa API: immutable posted picks + public track record + results store + VIP check (RevenueCat).
// Dependency-free (Node 18+). Storage is one JSON file — swap for a real database before heavy use.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const E = require('../src/engine/pickEngine');
const NY = require('../src/data/ny');
const CATALOG = require('./catalog.json');   // per-state game ids, sessions, local draw times and magayo codes (from the website)

const STATES = ['NY', 'FL', 'GA', 'TN', 'NJ', 'TX'];
const GAMES = { pick2: 2, pick3: 3, pick4: 4 };
const SESSIONS = ['morning', 'midday', 'day', 'evening', 'night'];

function todayET(now) { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now)); }

function createApp(opts) {
  const o = Object.assign({ dataFile: path.join(__dirname, 'data.json'), adminToken: '', rcSecret: '', fetchFn: (typeof fetch !== 'undefined' ? fetch : null), now: () => Date.now(), entitlement: 'vip', allowedOrigin: '', testVipIds: [], freeVip: false, siteFile: path.join(__dirname, 'site', 'index.html'), publicUrl: '', magayoKey: '', magayoMonthlyLimit: 950, magayoBase: 'https://www.magayo.com/api/results.php' }, opts);
  if (!o.adminToken || o.adminToken.length < 16) throw new Error('ADMIN_TOKEN must be set (16+ characters)');
  let db = { picks: [], results: [] };
  try { db = JSON.parse(fs.readFileSync(o.dataFile, 'utf8')); } catch (e) { /* first run */ }
  const results = new Map(db.results.map(r => [r.id, r]));
  const save = () => { db.results = Array.from(results.values()); const tmp = o.dataFile + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(db)); fs.renameSync(tmp, o.dataFile); };
  const vipCache = new Map();

  // ---- entitlement: asks RevenueCat; never trusts the client ----
  async function isVip(userId) {
    if (!userId || !/^[\w$.:-]{3,200}$/.test(userId)) return false;
    if (o.freeVip) return true;                            // VIP is free for now (FREE_VIP=1): any well-formed id may read picks
    if (o.testVipIds.indexOf(userId) >= 0) return true;   // explicit owner-set allowlist for testers (empty by default)
    const hit = vipCache.get(userId);
    if (hit && o.now() - hit.at < 60000) return hit.ok;
    let ok = false;
    try {
      if (!o.rcSecret) throw new Error('RC_SECRET not set');
      const r = await o.fetchFn('https://api.revenuecat.com/v1/subscribers/' + encodeURIComponent(userId), { headers: { Authorization: 'Bearer ' + o.rcSecret } });
      if (r.ok) {
        const j = await r.json(), ent = j.subscriber && j.subscriber.entitlements && j.subscriber.entitlements[o.entitlement];
        ok = !!ent && (ent.expires_date === null || Date.parse(ent.expires_date) > o.now());
      }
    } catch (e) { ok = false; }
    vipCache.set(userId, { ok, at: o.now() });
    return ok;
  }

  // ---- results ----
  function resultFor(pick) {
    const fam = pick.game === 'pick2' ? 'pick3' : pick.game;           // Pick-2 picks are scored on the last two digits of that session's Pick-3
    return results.get(E.recordId(pick.state, fam, pick.session, pick.drawDate)) || null;
  }
  const actualFor = (pick, rec) => rec ? (pick.game === 'pick2' ? rec.digits.slice(-2) : rec.digits) : null;

  async function settle() {
    const today = todayET(o.now());
    for (const p of db.picks) {
      if (p.status !== 'pending' || p.drawDate > today) continue;
      let rec = resultFor(p);
      if (!rec && p.state === 'NY' && o.fetchFn) {
        try {
          const day = await NY.fetchNYDay(o.fetchFn, p.drawDate);
          day.forEach(r => results.set(r.id, r));
          rec = resultFor(p);
        } catch (e) { /* feed unreachable: stay pending, never guess */ }
      }
      if (rec) { p.actual = actualFor(p, rec); p.hit = p.numbers.indexOf(p.actual) >= 0; p.status = 'settled'; p.settledAt = o.now(); }
    }
    save();
  }

  // Poisson-binomial upper tail: P(hits >= x) when pick i hits with probability q[i]
  function upperTail(q, x) {
    let dp = [1];
    q.forEach(p => { const nx = new Array(dp.length + 1).fill(0); dp.forEach((v, i) => { nx[i] += v * (1 - p); nx[i + 1] += v * p; }); dp = nx; });
    return dp.slice(x).reduce((a, b) => a + b, 0);
  }
  function summary() {
    const settled = db.picks.filter(p => p.status === 'settled');
    const q = settled.map(p => p.numbers.length / Math.pow(10, GAMES[p.game]));
    const hits = settled.filter(p => p.hit).length, expected = q.reduce((a, b) => a + b, 0);
    const pValue = settled.length ? Math.min(1, upperTail(q, hits)) : null;
    let verdict;
    if (settled.length < 30) verdict = 'Too few settled picks to say anything meaningful yet.';
    else if (pValue < 0.05 && hits > expected) verdict = 'Above chance so far — still weak evidence on its own; draws are random.';
    else verdict = 'No measurable edge over random selection so far.';
    return { posted: db.picks.length, settled: settled.length, pending: db.picks.filter(p => p.status === 'pending').length,
      voided: db.picks.filter(p => p.status === 'void').length, hits, expectedHits: expected, pValue, verdict,
      note: 'Every posted pick is counted, including voided ones. Picks cannot be edited or deleted after posting.' };
  }


  // ---- live collector: calls magayo SERVER-SIDE (the key never reaches a browser; CORS is not an issue for servers) ----
  const lastTry = new Map(), attempts = new Map();
  let lastCollect = null, pausedUntil = 0;   // pausedUntil: set when magayo says the API limit is reached (error 303)   // shown on /v1/status so problems are visible without logs
  function localNow(tz, now) {
    const p = {}; new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(now)).forEach(x => { p[x.type] = x.value; });
    return { date: p.year + '-' + p.month + '-' + p.day, minutes: +p.hour * 60 + +p.minute };
  }
  async function magayoFetch(code, date) {
    const url = o.magayoBase + '?api_key=' + encodeURIComponent(o.magayoKey) + '&game=' + encodeURIComponent(code) + (date ? '&draw=' + encodeURIComponent(date) : '');
    const mo = new Date(o.now()).toISOString().slice(0, 7);
    if (!db.quota || db.quota.month !== mo) db.quota = { month: mo, used: 0 };
    if (db.quota.used >= o.magayoMonthlyLimit) throw new Error('monthly budget reached (' + db.quota.used + '/' + o.magayoMonthlyLimit + ')');
    db.quota.used++; save();
    const r = await o.fetchFn(url); if (!r.ok) throw new Error('magayo HTTP ' + r.status);
    const j = await r.json(); if (j.error && Number(j.error) !== 0) throw new Error('magayo error ' + j.error);
    return { date: E.normalizeDate(String(j.draw || j.date || '').slice(0, 10)), digits: String(j.results || '').split(',')[0].replace(/\D/g, '') };
  }
  // Stores a result only if magayo's own draw date matches the date we asked about, and the digits validate. Never guesses.
  async function ingest(state, g, date, useLatest) {
    const got = await magayoFetch(g.magayo, useLatest ? null : date);   // today's draw: ask for the latest result and check its date; history: ask for the specific day
    if (!got.date || (date && got.date !== date)) return 'no-result';
    if (got.digits.length !== E.FAMILY_DIGITS[g.family]) return 'invalid';   // never zero-pad a provider value: a short result is wrong, not a leading zero
    const m = E.makeRecord({ state, family: g.family, session: g.session, date: got.date, digits: got.digits, source: 'magayo (' + g.magayo + ')', fetchedAt: o.now() });
    if (!m.record) return 'invalid';
    if (results.has(m.record.id)) return 'have';
    results.set(m.record.id, m.record); return 'added';
  }
  async function collect() {
    if (!o.magayoKey) return { skipped: 'MAGAYO_KEY not set' };
    if (o.now() < pausedUntil) return { skipped: 'paused: magayo API limit reached (303); retrying at ' + new Date(pausedUntil).toISOString() };
    const stat = { added: 0, tried: 0, errors: [], notes: [] };
    for (const st of Object.keys(CATALOG)) {
      const c = CATALOG[st], ln = localNow(c.tz, o.now());
      for (const g of c.games) {
        if (ln.minutes < g.hour * 60 + g.minute + 5) continue;                         // draw not finished yet
        if (results.has(E.recordId(st, g.family, g.session, ln.date))) continue;       // already have today's result
        const k = st + g.id; if (o.now() - (lastTry.get(k) || 0) < 15 * 60000) continue; // be gentle with the API quota (free plans are small)
        const ak = k + ln.date, n = (attempts.get(ak) || 0); if (n >= 5) continue;   // at most 5 tries per game per day
        attempts.set(ak, n + 1); lastTry.set(k, o.now());
        try { stat.tried++; const out = await ingest(st, g, ln.date, true); if (out === 'added') stat.added++; else if (out !== 'have') stat.notes.push(st + ' ' + g.id + ': ' + out); } catch (e) { stat.errors.push(st + ' ' + g.id + ': ' + e.message); if (/error (303|300|10\d)\b|monthly budget/.test(e.message)) { pausedUntil = o.now() + 60 * 60000; stat.errors.push('collector paused 60 min: ' + e.message); break; } }
      }
      if (o.now() < pausedUntil) break;
    }
    if (stat.added) save();
    if (stat.tried) lastCollect = { at: o.now(), pausedUntil: pausedUntil > o.now() ? pausedUntil : null, tried: stat.tried, added: stat.added, errors: stat.errors.slice(0, 8), notes: stat.notes.slice(0, 8) };
    return stat;
  }
  async function backfill(state, from, to) {      // uses one API call per game per day — mind your quota
    const c = CATALOG[state]; if (!c) throw new Error('unknown state');
    let added = 0, tried = 0; const errors = [];
    for (let d = Date.parse(from + 'T12:00:00Z'); d <= Date.parse(to + 'T12:00:00Z') && tried < 400; d += 864e5) {
      const date = new Date(d).toISOString().slice(0, 10);
      for (const g of c.games) { tried++; try { if (await ingest(state, g, date) === 'added') added++; } catch (e) { if (errors.length < 5) errors.push(g.id + ' ' + date + ': ' + e.message); } }
    }
    save(); return { tried, added, errors };
  }

  // ---- validation ----
  function validatePick(b) {
    const state = String(b.state || '').toUpperCase(), game = b.game, session = b.session, k = GAMES[game];
    if (STATES.indexOf(state) < 0) return 'unknown state';
    if (!k) return 'game must be pick2, pick3 or pick4';
    if (SESSIONS.indexOf(session) < 0) return 'unknown session';
    const date = E.normalizeDate(b.drawDate); if (!date) return 'invalid drawDate';
    if (date < todayET(o.now())) return 'cannot post a pick for a past date';
    if (!Array.isArray(b.numbers) || !b.numbers.length || b.numbers.length > 10) return 'numbers must be 1–10 values';
    const nums = [];
    for (const n of b.numbers) { if (typeof n !== 'string' || !new RegExp('^\\d{' + k + '}$').test(n)) return 'every number must be a ' + k + '-digit string (leading zeros kept)'; if (nums.indexOf(n) < 0) nums.push(n); }
    return { state, game, session, drawDate: date, numbers: nums, note: String(b.note || '').slice(0, 280) };
  }

  let corsHeaders = {};
  const json = (res, code, obj) => { res.writeHead(code, Object.assign({ 'Content-Type': 'application/json' }, corsHeaders)); res.end(JSON.stringify(obj)); };
  const body = req => new Promise((ok, bad) => { let s = ''; req.on('data', c => { s += c; if (s.length > 2e6) { bad(new Error('too large')); req.destroy(); } }); req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch (e) { bad(new Error('invalid JSON')); } }); });
  const isAdmin = req => { const h = String(req.headers.authorization || ''), tok = h.startsWith('Bearer ') ? h.slice(7) : ''; const a = Buffer.from(tok), b = Buffer.from(o.adminToken); return a.length === b.length && crypto.timingSafeEqual(a, b); };

  const handler = async (req, res) => {
    try {
      // Browser access (the website) only from the configured origin; the admin routes are never opened to browsers.
      corsHeaders = (o.allowedOrigin && req.headers.origin === o.allowedOrigin) ? { 'Access-Control-Allow-Origin': o.allowedOrigin, 'Vary': 'Origin' } : {};
      if (req.method === 'OPTIONS') { res.writeHead(204, Object.assign({ 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Allow-Headers': 'X-App-User-Id' }, corsHeaders)); return res.end(); }
      const u = new URL(req.url, 'http://x'), route = req.method + ' ' + u.pathname;
      // One deployment can serve the website too (same origin: no CORS, nothing to host separately). The page's apiBase is filled in from PUBLIC_URL.
      if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html') && fs.existsSync(o.siteFile)) {
        let page = fs.readFileSync(o.siteFile, 'utf8');
        // Use PUBLIC_URL only if it looks real; otherwise derive this server's own address from the request (a leftover placeholder must not break the site).
        let origin = (o.publicUrl && !/CHANGE-ME/i.test(o.publicUrl)) ? o.publicUrl.replace(/\/$/, '') : '';
        if (!origin && req.headers.host) { const fp = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim(); origin = (fp || (/^(localhost|127\.)/.test(req.headers.host) ? 'http' : 'https')) + '://' + req.headers.host; }
        if (origin) page = page.replace("apiBase: '',", "apiBase: " + JSON.stringify(origin) + ",");
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(page);
      }

      const sm = /^\/v1\/site\/([A-Za-z]{2})$/.exec(u.pathname);
      if (req.method === 'GET' && sm) {            // drop-in for the website's "custom endpoint" setting: ?game=<id>[&date=]
        const st = sm[1].toUpperCase(), g = CATALOG[st] && CATALOG[st].games.find(x => x.id === u.searchParams.get('game'));
        if (!g) return json(res, 404, { error: 'unknown state or game' });
        const date = E.normalizeDate(u.searchParams.get('date'));
        let rec = null;
        if (date) rec = results.get(E.recordId(st, g.family, g.session, date)) || null;
        else Array.from(results.values()).forEach(r => { if (r.state === st && r.family === g.family && r.session === g.session && (!rec || r.date > rec.date)) rec = r; });
        return json(res, 200, rec ? { draw_date: rec.date, digits: rec.digits.split('').map(Number), source: rec.source, fetchedAt: rec.fetchedAt } : { draw_date: null, digits: null });
      }
      if (route === 'GET /live') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(LIVE_HTML); }
      if (route === 'GET /v1/latest') {             // newest stored result per series (powers /live)
        const best = {}; results.forEach(r => { const k = r.state + r.family + r.session; if (!best[k] || r.date > best[k].date) best[k] = r; });
        return json(res, 200, { records: Object.keys(best).map(k => best[k]).map(r => ({ state: r.state, family: r.family, session: r.session, date: r.date, digits: r.digits })) });
      }
      if (route === 'GET /v1/history') {           // everything stored (for the analyzer). Optional ?state=XX
        const st = (u.searchParams.get('state') || '').toUpperCase();
        return json(res, 200, { records: Array.from(results.values()).filter(r => !st || r.state === st).map(r => [r.state, r.family, r.session, r.date, r.digits, r.source, r.fetchedAt]) });
      }
      if (route === 'GET /v1/status') {
        const per = {}; results.forEach(r => { const k = r.state + ' ' + r.family + ' ' + r.session; if (!per[k] || r.date > per[k].last) per[k] = { last: r.date, fetchedAt: r.fetchedAt }; });
        return json(res, 200, { collector: !!o.magayoKey, quota: db.quota || null, lastCollect, series: per });
      }
      if (route === 'GET /v1/picks/summary') { await settle(); return json(res, 200, summary()); }
      if (route === 'GET /v1/results') {
        const st = (u.searchParams.get('state') || '').toUpperCase(), date = E.normalizeDate(u.searchParams.get('date'));
        if (!date || STATES.indexOf(st) < 0) return json(res, 400, { error: 'state and date required' });
        return json(res, 200, { records: Array.from(results.values()).filter(r => r.state === st && r.date === date) });
      }
      if (route === 'GET /v1/picks') {
        if (!(await isVip(req.headers['x-app-user-id']))) return json(res, 403, { error: 'VIP required' });
        const date = E.normalizeDate(u.searchParams.get('date')) || todayET(o.now());
        await settle();
        return json(res, 200, { picks: db.picks.filter(p => p.drawDate === date) });
      }
      if (u.pathname.startsWith('/admin/')) {
        if (!isAdmin(req)) return json(res, 401, { error: 'unauthorized' });
        if (route === 'POST /admin/picks') {
          const v = validatePick(await body(req)); if (typeof v === 'string') return json(res, 400, { error: v });
          if (resultFor(v) || (v.game === 'pick2' && results.has(E.recordId(v.state, 'pick3', v.session, v.drawDate)))) return json(res, 409, { error: 'a result for that draw already exists' });
          const pick = Object.assign({ id: crypto.randomUUID(), createdAt: o.now(), status: 'pending' }, v);
          db.picks.push(pick); save(); return json(res, 201, pick);
        }
        const vm = /^\/admin\/picks\/([\w-]+)\/void$/.exec(u.pathname);
        if (req.method === 'POST' && vm) {
          const p = db.picks.find(x => x.id === vm[1]); if (!p) return json(res, 404, { error: 'not found' });
          if (p.status !== 'pending') return json(res, 409, { error: 'only pending picks can be voided' });
          const reason = String((await body(req)).reason || '').slice(0, 200); if (!reason) return json(res, 400, { error: 'reason required' });
          p.status = 'void'; p.voidReason = reason; p.voidedAt = o.now(); save(); return json(res, 200, p);
        }
        if (route === 'POST /admin/collect') return json(res, 200, await collect());
        if (route === 'POST /admin/backfill') { const b = await body(req); return json(res, 200, await backfill(String(b.state || '').toUpperCase(), E.normalizeDate(b.from), E.normalizeDate(b.to))); }
        if (route === 'POST /admin/results') {
          const b = await body(req), now = o.now(), added = [], rejected = [];
          const list = Array.isArray(b.records) ? b.records : [];
          if (typeof b.csv === 'string') { const r = E.importCSV(b.csv, b.defaults || {}, b.source || 'admin import', now); r.records.forEach(x => list.push(x)); r.report.rejected.forEach(x => rejected.push(x)); }
          list.forEach((x, i) => { const m = x.id ? { record: x } : E.makeRecord(Object.assign({ fetchedAt: now, source: b.source || 'admin import' }, x)); if (!m.record) return rejected.push({ row: i + 1, reason: m.error }); if (!results.has(m.record.id)) { results.set(m.record.id, m.record); added.push(m.record.id); } });
          save(); return json(res, 200, { added: added.length, rejected });
        }
      }
      json(res, 404, { error: 'not found' });
    } catch (e) { json(res, 400, { error: e.message }); }
  };
  return { handler, settle, summary, collect, backfill, _db: () => db, _results: results };
}

const LIVE_HTML = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>LottoNexa Live Results</title>\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<style>\n:root{--ink:#0E2A2E;--ink2:#143B40;--brass:#C9A15A;--mist:#9FB6B3;--paper:#F4EEDF}\n*{box-sizing:border-box}html,body{margin:0;height:100%;background:var(--ink);color:var(--paper);font-family:Inter,Segoe UI,Arial,sans-serif}\nbody{display:flex;flex-direction:column;padding:2.2vh 2.4vw;gap:2vh;overflow:hidden}\nheader{display:flex;align-items:baseline;justify-content:space-between;border-bottom:2px solid var(--brass);padding-bottom:1.2vh}\n.logo{font-size:4.2vh;font-weight:800;letter-spacing:.04em}.logo b{color:var(--brass)}\n.clock{font-size:2.4vh;color:var(--mist)}\nmain{flex:1;display:grid;gap:1.6vh 1.4vw;grid-template-columns:repeat(var(--cols,3),1fr);align-content:start}\n.st{background:var(--ink2);border:1px solid rgba(201,161,90,.35);border-radius:1.2vh;padding:1.4vh 1.2vw}\n.st h2{margin:0 0 1vh;font-size:2.6vh;color:var(--brass);letter-spacing:.06em}\n.row{display:flex;align-items:center;justify-content:space-between;padding:.7vh 0;border-top:1px solid rgba(159,182,179,.18)}\n.row:first-of-type{border-top:0}\n.nm{font-size:1.9vh;color:var(--mist);line-height:1.15}.nm i{display:block;font-style:normal;font-size:1.5vh;opacity:.8}\n.balls{display:flex;gap:.5vw}.b{width:4.2vh;height:4.2vh;border-radius:50%;background:var(--paper);color:var(--ink);font-weight:800;font-size:2.6vh;display:flex;align-items:center;justify-content:center}\n.old .b{background:rgba(244,238,223,.28);color:var(--paper)}\n.none{font-size:1.8vh;color:var(--mist);font-style:italic}\nfooter{font-size:1.5vh;color:var(--mist);display:flex;justify-content:space-between}\n</style></head><body>\n<header><div class=\"logo\">LOTTO<b>NEXA</b> \u00b7 Live Results</div><div class=\"clock\" id=\"clock\"></div></header>\n<main id=\"grid\"></main>\n<footer><span>Results are informational only. Draws are random; nothing here predicts future draws. Play responsibly \u2014 1-800-GAMBLER.</span><span id=\"upd\"></span></footer>\n<script>\nvar Q=new URLSearchParams(location.search);\nvar STATES=(Q.get('states')||'NY,FL,GA,TN,NJ,TX').toUpperCase().split(',');\nvar SC=parseFloat(Q.get('scale')||'1');document.documentElement.style.fontSize=(SC*100)+'%';\ndocument.getElementById('grid').style.setProperty('--cols',Q.get('cols')||Math.min(3,STATES.length));\nvar NAMES={NY:'NEW YORK',FL:'FLORIDA',GA:'GEORGIA',TN:'TENNESSEE',NJ:'NEW JERSEY',TX:'TEXAS'};\nvar GN={NY:{pick3:'Numbers',pick4:'Win 4'},FL:{pick3:'Pick 3',pick4:'Pick 4'},GA:{pick3:'Cash 3',pick4:'Cash 4'},TN:{pick3:'Cash 3',pick4:'Cash 4'},NJ:{pick3:'Pick 3',pick4:'Pick 4'},TX:{pick3:'Pick 3',pick4:'Daily 4'}};\nvar ORDER=['morning','day','midday','evening','night'];\nfunction ymdET(){return new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York'}).format(new Date());}\nfunction rowHTML(r){var old=r.date!==ymdET();var b='';for(var i=0;i<r.digits.length;i++)b+='<div class=\"b\">'+r.digits[i]+'</div>';\n return '<div class=\"row'+(old?' old':'')+'\"><div class=\"nm\">'+GN[r.state][r.family]+' \u00b7 '+r.session.charAt(0).toUpperCase()+r.session.slice(1)+'<i>'+r.date+(old?'':' \u00b7 today')+'</i></div><div class=\"balls\">'+b+'</div></div>';}\nasync function nyRecs(){\n var res=await fetch('https://data.ny.gov/resource/hsys-3def.json?$order=draw_date%20DESC&$limit=2');if(!res.ok)throw 0;var rows=await res.json(),out=[];\n rows.forEach(function(w){var d=String(w.draw_date||'').slice(0,10);\n  [['midday','pick3',w.midday_daily,3],['evening','pick3',w.evening_daily,3],['midday','pick4',w.midday_win_4,4],['evening','pick4',w.evening_win_4,4]].forEach(function(x){\n   var v=String(x[2]==null?'':x[2]).replace(/\\D/g,'');if(v.length===x[3]&&d)out.push({state:'NY',family:x[1],session:x[0],date:d,digits:v});});});return out;}\nasync function load(){\n var recs=[];\n try{var j=await (await fetch('/v1/latest')).json();recs=j.records||[];}catch(e){}\n if(STATES.indexOf('NY')>=0){try{recs=recs.concat(await nyRecs());}catch(e){}}\n var best={};recs.forEach(function(r){var k=r.state+r.family+r.session;if(!best[k]||r.date>best[k].date)best[k]=r;});\n var h='';STATES.forEach(function(s){var list=Object.keys(best).map(function(k){return best[k];}).filter(function(r){return r.state===s;});\n  list.sort(function(a,b){return (a.family<b.family?-1:1)||0;});\n  list.sort(function(a,b){return a.family===b.family?ORDER.indexOf(a.session)-ORDER.indexOf(b.session):(a.family<b.family?-1:1);});\n  h+='<section class=\"st\"><h2>'+(NAMES[s]||s)+'</h2>'+(list.length?list.map(rowHTML).join(''):'<div class=\"none\">No results received yet</div>')+'</section>';});\n document.getElementById('grid').innerHTML=h;document.getElementById('upd').textContent='Updated '+new Date().toLocaleTimeString('en-US',{timeZone:'America/New_York'})+' ET';}\nfunction tick(){document.getElementById('clock').textContent=new Date().toLocaleString('en-US',{timeZone:'America/New_York',weekday:'short',month:'short',day:'numeric',hour:'numeric',minute:'2-digit'})+' ET';}\ntick();setInterval(tick,15000);load();setInterval(load,30000);\n</script></body></html>\n";
module.exports = { createApp, todayET };
if (require.main === module) {
  const app = createApp({ adminToken: process.env.ADMIN_TOKEN || '', rcSecret: process.env.RC_SECRET || '', allowedOrigin: process.env.ALLOWED_ORIGIN || '', freeVip: process.env.FREE_VIP === '1', publicUrl: process.env.PUBLIC_URL || '', magayoKey: process.env.MAGAYO_KEY || '', magayoMonthlyLimit: +process.env.MAGAYO_MONTHLY_LIMIT || 950, dataFile: process.env.DATA_FILE || path.join(__dirname, 'data.json'), testVipIds: (process.env.TEST_VIP_IDS || '').split(',').map(x => x.trim()).filter(Boolean) });
  const port = +process.env.PORT || 8787;
  if (process.env.MAGAYO_KEY) { setInterval(() => app.collect().catch(e => console.error('collect', e.message)), 5 * 60000); app.collect().catch(() => {}); }
  http.createServer(app.handler).listen(port, () => console.log('LottoNexa API on :' + port + ' (put it behind HTTPS)'));
}
