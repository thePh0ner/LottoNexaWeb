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
  const o = Object.assign({ dataFile: path.join(__dirname, 'data.json'), adminToken: '', rcSecret: '', fetchFn: (typeof fetch !== 'undefined' ? fetch : null), now: () => Date.now(), entitlement: 'vip', allowedOrigin: '', testVipIds: [], freeVip: false, siteFile: path.join(__dirname, 'site', 'index.html'), publicUrl: '', magayoKey: '', stripeSecret: '', usKey: '', requireLogin: false, creditPacks: [], passHours: 24, magayoMonthlyLimit: 950, magayoBase: 'https://www.magayo.com/api/results.php' }, opts);
  if (!o.adminToken || o.adminToken.length < 16) throw new Error('ADMIN_TOKEN must be set (16+ characters)');
  let db = { picks: [], results: [] };
  try { db = JSON.parse(fs.readFileSync(o.dataFile, 'utf8')); } catch (e) { /* first run */ }
  db.live = db.live || { promos: [], nySlide: true, footer: { en: '', es: '', ht: '' }, tchala: [] }; db.users = db.users || {}; db.sessions = db.sessions || {}; db.credits = db.credits || {}; db.stripeSeen = db.stripeSeen || {}; db.stripeUnmatched = db.stripeUnmatched || [];
  const results = new Map(db.results.map(r => [r.id, r]));
  const save = () => { db.results = Array.from(results.values()); const tmp = o.dataFile + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(db)); fs.renameSync(tmp, o.dataFile); };
  const vipCache = new Map();
  // ---- credits: bought with Stripe, spent 1 per 24h VIP pass. Balances live on the server; the page only displays them. ----
  const validUid = u => typeof u === 'string' && /^[\w$.:-]{3,200}$/.test(u);
  const acct = u => db.credits[u] || (db.credits[u] = { balance: 0, passUntil: 0 });
  const passActive = u => !!(db.credits[u] && db.credits[u].passUntil > o.now());

  // ---- accounts: email + password (scrypt), opaque session tokens (only their hash is stored) ----
  const scrypt = (pw, salt) => new Promise((ok, bad) => crypto.scrypt(pw, salt, 64, (e, k) => e ? bad(e) : ok(k)));
  const sha = t => crypto.createHash('sha256').update(String(t)).digest('hex');
  const normEmail = e => String(e || '').trim().toLowerCase();
  const emailOk = e => e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);
  const byEmail = e => Object.keys(db.users).map(k => db.users[k]).find(u => u.email === e) || null;
  const fails = new Map();                                   // login throttle: 5 wrong passwords -> 15 min pause per email+ip
  const throttled = k => { const f = fails.get(k); return !!(f && f.until > o.now()); };
  const failed = k => { const f = fails.get(k) || { n: 0, until: 0 }; f.n++; if (f.n >= 5) { f.until = o.now() + 15 * 60000; f.n = 0; } fails.set(k, f); };
  async function newSession(uid) {
    const token = crypto.randomBytes(32).toString('base64url'), now = o.now();
    Object.keys(db.sessions).forEach(h => { if (db.sessions[h].exp < now) delete db.sessions[h]; });
    db.sessions[sha(token)] = { uid, exp: now + 30 * 86400e3 }; save(); return token;
  }
  const sessionUser = req => { const t = req.headers['x-session']; if (!t) return null; const s = db.sessions[sha(t)]; return s && s.exp > o.now() && db.users[s.uid] ? db.users[s.uid] : null; };
  const publicUser = u => ({ id: u.id, email: u.email });
  // who is calling? A logged-in account always wins; the anonymous app id is accepted only when login is not required.
  const callerId = req => { const u = sessionUser(req); if (u) return u.id; return o.requireLogin ? null : (req.headers['x-app-user-id'] || null); };

  // ---- entitlement: asks RevenueCat; never trusts the client ----
  async function isVip(userId) {
    if (!userId || !/^[\w$.:-]{3,200}$/.test(userId)) return false;
    if (o.freeVip) return true;                            // VIP is free for now (FREE_VIP=1): any well-formed id may read picks
    if (o.testVipIds.indexOf(userId) >= 0) return true;   // explicit owner-set allowlist for testers (empty by default)
    if (passActive(userId)) return true;                  // a paid-for credit pass is still running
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
  // New York publishes to a free open-data feed, but it can lag by hours. Read that first (costs nothing); the paid provider is only asked
  // when a NY draw is still missing NY_GRACE minutes after it happened.
  const NY_GRACE = 30; let nyTry = 0;
  async function collectNYFree(stat) {
    if (!o.fetchFn || o.now() - nyTry < 5 * 60000) return; nyTry = o.now();
    const ln = localNow('America/New_York', o.now());
    if (!CATALOG.NY.games.some(g => ln.minutes >= g.hour * 60 + g.minute + 2 && !results.has(E.recordId('NY', g.family, g.session, ln.date)))) return;
    try { const day = await NY.fetchNYDay(o.fetchFn, ln.date); let n = 0; day.forEach(r => { if (!results.has(r.id)) { results.set(r.id, r); n++; } }); if (n) { stat.added += n; save(); } }
    catch (e) { stat.notes.push('NY free feed: ' + e.message); }
  }
  async function collect() {
    const pre = { added: 0, errors: [], notes: [] }; await collectNYFree(pre);
    if (!o.magayoKey) return { skipped: 'MAGAYO_KEY not set', added: pre.added };
    if (o.now() < pausedUntil) return { skipped: 'paused: magayo API limit reached (303); retrying at ' + new Date(pausedUntil).toISOString() };
    const stat = { added: pre.added, tried: 0, errors: [], notes: pre.notes };
    for (const st of Object.keys(CATALOG)) {
      const c = CATALOG[st], ln = localNow(c.tz, o.now());
      for (const g of c.games) {
        if (ln.minutes < g.hour * 60 + g.minute + (st === 'NY' ? NY_GRACE : 5)) continue;   // draw not finished yet (NY: give the free feed time first)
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

  // ---- live board content (promo window, footer message, Tchala guide). Admin-written; the public board only reads it. ----
  const LANGS = ['en', 'es', 'ht'], clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const tri = (x, n) => { const r = {}; LANGS.forEach(l => { r[l] = clip(x && x[l], n); }); return r; };
  const rid = p => p + crypto.randomBytes(5).toString('hex');
  const liveWindow = p => { const d = todayET(o.now()); return p.active && (!p.from || d >= p.from) && (!p.to || d <= p.to); };
  const cleanNums = a => { const out = []; (Array.isArray(a) ? a : String(a || '').split(/[\s,;]+/)).forEach(n => { n = String(n).trim(); if (/^\d{2,4}$/.test(n) && out.indexOf(n) < 0) out.push(n); }); return out.slice(0, 8); };
  function parseTchala(text) {    // lines:  english | español | kreyòl | 12 45 67    or    word = 12 45 67
    const ok = [], bad = [];
    String(text || '').split(/\r?\n/).forEach((ln, i) => {
      ln = ln.trim(); if (!ln) return; let words, nums;
      if (ln.indexOf('|') >= 0) { const p = ln.split('|').map(x => x.trim()); nums = p.pop(); words = p.length === 1 ? { en: p[0], es: p[0], ht: p[0] } : { en: p[0] || '', es: p[1] || '', ht: p[2] || '' }; }
      else { const m = ln.split('='); if (m.length !== 2) { bad.push(i + 1); return; } words = { en: m[0].trim(), es: m[0].trim(), ht: m[0].trim() }; nums = m[1]; }
      const n = cleanNums(nums), w = tri(words, 60);
      if (!n.length || !(w.en || w.es || w.ht)) { bad.push(i + 1); return; }
      ok.push({ id: rid('t_'), word: w, numbers: n });
    });
    return { ok, bad };
  }
  let corsHeaders = {};
  const json = (res, code, obj) => { res.writeHead(code, Object.assign({ 'Content-Type': 'application/json' }, corsHeaders)); res.end(JSON.stringify(obj)); };
  const rawBody = req => new Promise((ok, bad) => { const c = []; let n = 0; req.on('data', d => { n += d.length; if (n > 1e6) { bad(new Error('too large')); req.destroy(); } else c.push(d); }); req.on('end', () => ok(Buffer.concat(c).toString('utf8'))); req.on('error', bad); });
  function stripeVerified(raw, header) {      // Stripe signs "<timestamp>.<payload>" with HMAC-SHA256; reject old timestamps
    if (!o.stripeSecret || !header) return false;
    const parts = String(header).split(',').map(x => x.trim().split('=')), t = (parts.find(p => p[0] === 't') || [])[1], sigs = parts.filter(p => p[0] === 'v1').map(p => p[1]);
    if (!t || !sigs.length || Math.abs(o.now() / 1000 - Number(t)) > 300) return false;
    const want = crypto.createHmac('sha256', o.stripeSecret).update(t + '.' + raw).digest('hex');
    return sigs.some(s => s && s.length === want.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(want)));
  }
  const body = req => new Promise((ok, bad) => { let s = ''; req.on('data', c => { s += c; if (s.length > 2e6) { bad(new Error('too large')); req.destroy(); } }); req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch (e) { bad(new Error('invalid JSON')); } }); });
  const isAdmin = req => { const h = String(req.headers.authorization || ''), tok = h.startsWith('Bearer ') ? h.slice(7) : ''; const a = Buffer.from(tok), b = Buffer.from(o.adminToken); return a.length === b.length && crypto.timingSafeEqual(a, b); };

  const handler = async (req, res) => {
    try {
      // Browser access (the website) only from the configured origin; the admin routes are never opened to browsers.
      corsHeaders = (o.allowedOrigin && req.headers.origin === o.allowedOrigin) ? { 'Access-Control-Allow-Origin': o.allowedOrigin, 'Vary': 'Origin' } : {};
      if (req.method === 'OPTIONS') { res.writeHead(204, Object.assign({ 'Access-Control-Allow-Methods': req.url.split('?')[0] === '/v1/vip/unlock' ? 'GET, POST' : 'GET', 'Access-Control-Allow-Headers': 'X-App-User-Id, X-Session, Content-Type' }, corsHeaders)); return res.end(); }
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
      if (route === 'GET /admin') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'X-Frame-Options': 'DENY' }); return res.end(ADMIN_HTML); }
      if (route === 'GET /v1/live-config') {
        const L = db.live; return json(res, 200, { nySlide: L.nySlide !== false, footer: L.footer, promos: L.promos.filter(liveWindow).map(p => ({ id: p.id, title: p.title, body: p.body, imageUrl: p.imageUrl, seconds: p.seconds })), tchala: L.tchala.map(t => ({ word: t.word, numbers: t.numbers, featured: !!t.featured })) });
      }
      if (route === 'GET /live') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(LIVE_HTML); }
      if (route === 'GET /v1/board') {              // today's slots per state (empty until drawn) + the newest stored result; powers /live
        const nowMs = o.now(), et = localNow('America/New_York', nowMs), states = {}; let latest = null;
        for (const st of Object.keys(CATALOG)) {
          const c = CATALOG[st], ln = localNow(c.tz, nowMs); let diff = et.minutes - ln.minutes; if (diff > 720) diff -= 1440; if (diff < -720) diff += 1440;
          const by = {};
          c.games.forEach(g => {
            const t = (((g.hour * 60 + g.minute + diff) % 1440) + 1440) % 1440, sl = by[g.session] || (by[g.session] = { session: g.session, time: t, order: g.hour * 60 + g.minute, pick3: null, pick4: null });
            const r = results.get(E.recordId(st, g.family, g.session, ln.date)); if (r) { sl[g.family] = r.digits; if (!latest || r.fetchedAt > latest.at) latest = { state: st, family: g.family, session: g.session, digits: r.digits, time: t, at: r.fetchedAt }; }
          });
          states[st] = { slots: Object.keys(by).map(k => by[k]).sort((a, b) => a.order - b.order) };
        }
        return json(res, 200, { date: et.date, states, latest });
      }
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
      if (route === 'POST /v1/auth/signup' || route === 'POST /v1/auth/login') {
        const b = await body(req), email = normEmail(b.email), pw = String(b.password || ''), key = email + '|' + (req.socket.remoteAddress || '');
        if (!emailOk(email)) return json(res, 400, { error: 'Enter a valid email address' });
        if (route.endsWith('signup')) {
          if (pw.length < 8 || pw.length > 128) return json(res, 400, { error: 'Password must be 8–128 characters' });
          if (b.adult !== true) return json(res, 400, { error: 'You must confirm you are 18 or older' });
          if (byEmail(email)) return json(res, 409, { error: 'An account with that email already exists. Log in instead.' });
          const salt = crypto.randomBytes(16).toString('hex'), id = 'u_' + crypto.randomBytes(12).toString('hex');
          db.users[id] = { id, email, salt, hash: (await scrypt(pw, salt)).toString('hex'), created: o.now(), adult: true }; save();
          return json(res, 201, { token: await newSession(id), user: publicUser(db.users[id]) });
        }
        if (throttled(key)) return json(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
        const u = byEmail(email); let good = false;
        if (u) { const h = await scrypt(pw, u.salt), w = Buffer.from(u.hash, 'hex'); good = h.length === w.length && crypto.timingSafeEqual(h, w); } else await scrypt(pw, 'x'.repeat(32));
        if (!good) { failed(key); return json(res, 401, { error: 'Wrong email or password' }); }
        fails.delete(key); return json(res, 200, { token: await newSession(u.id), user: publicUser(u) });
      }
      if (route === 'POST /v1/auth/logout') { const t = req.headers['x-session']; if (t && db.sessions[sha(t)]) { delete db.sessions[sha(t)]; save(); } return json(res, 200, { ok: true }); }
      if (route === 'GET /v1/auth/me') { const u = sessionUser(req); return u ? json(res, 200, { user: publicUser(u) }) : json(res, 401, { error: 'not logged in' }); }
      if (route === 'GET /v1/credits/packs') return json(res, 200, { packs: o.creditPacks.map(p => ({ id: p.id, credits: p.credits, amount_cents: p.amount_cents, currency: p.currency || 'usd', label: p.label || (p.credits + ' credits'), url: p.url })), passHours: o.passHours });
      if (route === 'GET /v1/credits') {
        const su = sessionUser(req); if (!su) return json(res, 401, { error: 'Log in to see your credits' });
        const id = su.id, a = db.credits[id] || { balance: 0, passUntil: 0 };
        return json(res, 200, { user: publicUser(su), balance: a.balance, vipUntil: a.passUntil > o.now() ? a.passUntil : null, vip: await isVip(id), free: !!o.freeVip });
      }
      if (route === 'POST /v1/vip/unlock') {      // spends 1 credit for a pass; never charges twice while a pass is running
        const su = sessionUser(req); if (!su) return json(res, 401, { error: 'Log in to use credits' });
        const id = su.id, a = acct(id);
        if (a.passUntil > o.now()) return json(res, 200, { ok: true, already: true, vipUntil: a.passUntil, balance: a.balance });
        if (a.balance < 1) return json(res, 402, { error: 'Not enough credits', balance: a.balance });
        a.balance -= 1; a.passUntil = o.now() + o.passHours * 3600e3; save();
        return json(res, 200, { ok: true, vipUntil: a.passUntil, balance: a.balance });
      }
      if (route === 'POST /webhooks/stripe') {    // Stripe tells us a payment succeeded; only a correctly signed event adds credits
        if (!o.stripeSecret) return json(res, 503, { error: 'payments not configured' });
        const raw = await rawBody(req);
        if (!stripeVerified(raw, req.headers['stripe-signature'])) return json(res, 400, { error: 'bad signature' });
        let ev; try { ev = JSON.parse(raw); } catch (e) { return json(res, 400, { error: 'invalid JSON' }); }
        if (ev.type === 'checkout.session.completed' || ev.type === 'checkout.session.async_payment_succeeded') {
          const s = (ev.data && ev.data.object) || {};
          if (s.payment_status === 'paid' && s.id && !db.stripeSeen[s.id]) {
            const uidv = s.client_reference_id;
            const pack = o.creditPacks.find(p => p.amount_cents === s.amount_total && String(p.currency || 'usd').toLowerCase() === String(s.currency || '').toLowerCase());
            if (validUid(uidv) && db.users[uidv] && pack) { acct(uidv).balance += pack.credits; db.stripeSeen[s.id] = { uid: uidv, credits: pack.credits, at: o.now() }; }
            else { db.stripeSeen[s.id] = { unmatched: true, at: o.now() }; db.stripeUnmatched.push({ id: s.id, amount: s.amount_total, currency: s.currency, ref: uidv || null, at: o.now() }); }
            save();
          }
        }
        return json(res, 200, { received: true });
      }
      if (route === 'GET /v1/picks/summary') { await settle(); return json(res, 200, summary()); }
      if (route === 'GET /v1/results') {
        const st = (u.searchParams.get('state') || '').toUpperCase(), date = E.normalizeDate(u.searchParams.get('date'));
        if (!date || STATES.indexOf(st) < 0) return json(res, 400, { error: 'state and date required' });
        return json(res, 200, { records: Array.from(results.values()).filter(r => r.state === st && r.date === date) });
      }
      if (route === 'GET /v1/picks') {
        const cid = callerId(req); if (!cid) return json(res, o.requireLogin ? 401 : 403, { error: o.requireLogin ? 'Log in to open VIP' : 'VIP required' });
        if (!(await isVip(cid))) return json(res, 403, { error: 'VIP required' });
        const date = E.normalizeDate(u.searchParams.get('date')) || todayET(o.now());
        await settle();
        return json(res, 200, { picks: db.picks.filter(p => p.drawDate === date) });
      }
      if (u.pathname.startsWith('/admin/')) {
        const ak = 'admin|' + (req.socket.remoteAddress || '');
        if (throttled(ak)) return json(res, 429, { error: 'Too many wrong tokens. Try again in 15 minutes.' });
        if (!isAdmin(req)) { failed(ak); return json(res, 401, { error: 'unauthorized' }); }
        if (route === 'GET /admin/live') return json(res, 200, { live: db.live });
        if (route === 'POST /admin/live/settings') {
          const b = await body(req); if (typeof b.nySlide === 'boolean') db.live.nySlide = b.nySlide; if (b.footer) db.live.footer = tri(b.footer, 200); save(); return json(res, 200, { live: db.live });
        }
        if (route === 'POST /admin/live/promos') {
          const b = await body(req), title = tri(b.title, 80), text = tri(b.body, 300);
          if (!title.en && !text.en) return json(res, 400, { error: 'English title or text is required' });
          if (db.live.promos.length >= 30) return json(res, 400, { error: 'At most 30 promos — delete one first' });
          const img = clip(b.imageUrl, 300); if (img && !/^https:\/\/[^\s"'<>]+$/.test(img)) return json(res, 400, { error: 'Image link must start with https://' });
          const from = b.from ? E.normalizeDate(b.from) : '', to = b.to ? E.normalizeDate(b.to) : ''; if ((b.from && !from) || (b.to && !to)) return json(res, 400, { error: 'Invalid date' });
          const p = { id: rid('p_'), title, body: text, imageUrl: img, seconds: Math.min(60, Math.max(5, parseInt(b.seconds, 10) || 10)), from, to, active: b.active !== false, created: o.now() };
          db.live.promos.push(p); save(); return json(res, 201, p);
        }
        const mp = /^POST \/admin\/live\/promos\/(p_[0-9a-f]+)\/(delete|toggle)$/.exec(route);
        if (mp) { const i = db.live.promos.findIndex(p => p.id === mp[1]); if (i < 0) return json(res, 404, { error: 'not found' }); if (mp[2] === 'delete') db.live.promos.splice(i, 1); else db.live.promos[i].active = !db.live.promos[i].active; save(); return json(res, 200, { ok: true }); }
        if (route === 'POST /admin/live/tchala') {
          const b = await body(req), w = tri(b.word, 60), n = cleanNums(b.numbers);
          if (!(w.en || w.es || w.ht) || !n.length) return json(res, 400, { error: 'A word and at least one 2–4 digit number are required' });
          if (db.live.tchala.length >= 2000) return json(res, 400, { error: 'Tchala list is full (2000)' });
          const t = { id: rid('t_'), word: w, numbers: n, featured: !!b.featured }; db.live.tchala.push(t); save(); return json(res, 201, t);
        }
        if (route === 'POST /admin/live/tchala/import') {
          const b = await body(req), r = parseTchala(b.text), room = 2000 - db.live.tchala.length;
          r.ok.slice(0, room).forEach(t => db.live.tchala.push(t)); save(); return json(res, 200, { added: Math.min(r.ok.length, room), badLines: r.bad });
        }
        const mf = /^POST \/admin\/live\/tchala\/(t_[0-9a-f]+)\/feature$/.exec(route);
        if (mf) { const t = db.live.tchala.find(x => x.id === mf[1]); if (!t) return json(res, 404, { error: 'not found' }); t.featured = !t.featured; save(); return json(res, 200, { featured: t.featured }); }
        const mt = /^POST \/admin\/live\/tchala\/(t_[0-9a-f]+)\/delete$/.exec(route);
        if (mt) { const i = db.live.tchala.findIndex(t => t.id === mt[1]); if (i < 0) return json(res, 404, { error: 'not found' }); db.live.tchala.splice(i, 1); save(); return json(res, 200, { ok: true }); }
        if (route === 'GET /admin/probe') {          // look at a raw uslotteryapi.com response WITHOUT exposing the key (fixed host, validated path); each call uses 1 request of your quota
          const path = u.searchParams.get('path') || '';
          if (!o.usKey) return json(res, 503, { error: 'USLOTTERY_API_KEY is not set' });
          if (!/^\/[A-Za-z0-9_\-\/.?=&,%]{0,200}$/.test(path) || path.includes('..') || path.includes('//')) return json(res, 400, { error: 'path must look like /lotteries/latest?game=ny-numbers' });
          try {
            const r = await o.fetchFn('https://uslotteryapi.com/api/v1' + path, { headers: { 'x-api-key': o.usKey, Accept: 'application/json' } });
            const t = await r.text(); return json(res, 200, { status: r.status, body: t.slice(0, 6000), truncated: t.length > 6000 });
          } catch (e) { return json(res, 502, { error: e.message }); }
        }
        if (route === 'GET /admin/picks') {          // every pick for a date, any status (the public list needs VIP)
          const d = E.normalizeDate(u.searchParams.get('date')) || todayET(o.now()); await settle();
          return json(res, 200, { picks: db.picks.filter(p => p.drawDate === d) });
        }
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
        if (route === 'POST /admin/credits/grant') {   // manual fix-ups (e.g. a refund or a payment that did not match a pack)
          const b = await body(req); if (b.email) { const t = byEmail(normEmail(b.email)); if (t) b.userId = t.id; } if (!validUid(b.userId) || !Number.isInteger(b.credits) || Math.abs(b.credits) > 1000) return json(res, 400, { error: 'userId and integer credits required' });
          const a = acct(b.userId); a.balance = Math.max(0, a.balance + b.credits); save(); return json(res, 200, { balance: a.balance });
        }
        if (route === 'GET /admin/credits/unmatched') return json(res, 200, { unmatched: db.stripeUnmatched });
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

const ADMIN_HTML = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"robots\" content=\"noindex,nofollow\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<title>LottoNexa Admin</title>\n<style>\n:root{--ink:#0E2A2E;--card:#143B40;--brass:#C9A15A;--mist:#9FB6B3;--paper:#F4EEDF}\n*{box-sizing:border-box}body{margin:0;background:var(--ink);color:var(--paper);font:15px/1.4 system-ui,Segoe UI,Arial,sans-serif;padding:14px;max-width:760px;margin:auto}\nh1{font-size:22px;margin:4px 0 12px}h1 b{color:var(--brass)}h2{font-size:16px;margin:0 0 8px;color:var(--brass)}\n.card{background:var(--card);border:1px solid rgba(201,161,90,.4);border-radius:10px;padding:12px;margin:12px 0}\nlabel{display:block;font-size:12px;color:var(--mist);margin:8px 0 3px}\ninput,select,textarea{width:100%;padding:9px;border-radius:7px;border:1px solid #2c5a5f;background:#0b2226;color:var(--paper);font:inherit}\n.row{display:grid;grid-template-columns:1fr 1fr;gap:8px}\nbutton{padding:10px 14px;border-radius:8px;border:0;background:var(--brass);color:#1b1405;font-weight:700;margin-top:10px;cursor:pointer}\nbutton.sec{background:transparent;border:1px solid var(--brass);color:var(--brass)}button.sm{padding:5px 9px;margin:0;font-size:12px}\n.msg{margin-top:8px;padding:8px;border-radius:7px;font-size:13px}.ok{background:#1d5a45}.err{background:#6e2b2b}\n.pk{border-top:1px solid rgba(159,182,179,.25);padding:8px 0;font-size:14px}.pk small{color:var(--mist)}\n.hide{display:none}code{background:#0b2226;padding:1px 5px;border-radius:4px}\n</style></head><body>\n<h1>LOTTO<b>NEXA</b> \u00b7 Admin</h1>\n<div class=\"card\" id=\"login\"><h2>Unlock</h2><p style=\"margin:0 0 6px;color:var(--mist);font-size:13px\">Enter your admin token (the <code>ADMIN_TOKEN</code> secret in Fly). It stays only in this browser tab and is never saved.</p>\n<input id=\"tok\" type=\"password\" placeholder=\"Admin token\" autocomplete=\"off\"><button id=\"go\">Unlock</button><div id=\"lmsg\"></div></div>\n<div id=\"app\" class=\"hide\">\n <div class=\"card\"><h2>Post a pick</h2>\n  <div class=\"row\"><div><label>State</label><select id=\"st\"><option>NY</option><option>FL</option><option>GA</option><option>TN</option><option>NJ</option><option>TX</option></select></div>\n  <div><label>Game</label><select id=\"gm\"><option value=\"pick3\">Pick 3 / Cash 3 / Numbers</option><option value=\"pick4\">Pick 4 / Cash 4 / Win 4 / Daily 4</option><option value=\"pick2\">Pick 2 (last 2 digits of Pick 3)</option></select></div></div>\n  <div class=\"row\"><div><label>Session</label><select id=\"se\"><option>morning</option><option selected>midday</option><option>day</option><option>evening</option><option>night</option></select></div>\n  <div><label>Draw date</label><input id=\"dt\" type=\"date\"></div></div>\n  <label>Numbers \u2014 one or more, separated by commas or spaces (keep leading zeros, e.g. 07 58 50)</label><textarea id=\"nums\" rows=\"2\" placeholder=\"07, 58, 50\"></textarea>\n  <label>Note (optional, max 280 characters)</label><input id=\"note\" maxlength=\"280\">\n  <button id=\"post\">Post pick</button><div id=\"pmsg\"></div>\n  <p style=\"font-size:12px;color:var(--mist);margin:8px 0 0\">Posted picks can\u2019t be edited. A pick for a draw that already has a result is refused. Wrong pick? Void it below (with a reason) before the draw.</p></div>\n <div class=\"card\"><h2>Picks for a date</h2><div class=\"row\"><input id=\"ldt\" type=\"date\"><button class=\"sec\" id=\"reload\" style=\"margin:0\">Show</button></div><div id=\"list\"></div></div>\n <div class=\"card\"><h2>Give credits to a member</h2><div class=\"row\"><div><label>Member email</label><input id=\"gem\" type=\"email\"></div><div><label>Credits (negative removes)</label><input id=\"gcr\" type=\"number\" value=\"1\"></div></div><button id=\"grant\">Apply</button><div id=\"gmsg\"></div></div>\n <div class=\"card\"><h2>Payments that didn\u2019t match</h2><div id=\"unm\">\u2014</div><button class=\"sec\" id=\"unr\">Refresh</button></div>\n <div class=\"card\"><h2>Data source probe (uslotteryapi.com)</h2><p style=\"margin:0 0 6px;color:var(--mist);font-size:13px\">Shows the raw answer from the API using the server's key. Each tap uses 1 request of your quota.</p><input id=\"prp\" value=\"/states/fl/games\"><button id=\"prb\">Fetch</button><pre id=\"pro\" style=\"white-space:pre-wrap;word-break:break-word;font-size:12px;max-height:300px;overflow:auto\"></pre></div>\n\n <div class=\"card\"><h2>Live board (YouTube) \u2014 window &amp; footer</h2>\n  <label><input type=\"checkbox\" id=\"nysl\" style=\"width:auto\"> Show New York results in the rotating window</label>\n  <label>Footer message (replaces the default VIP text; leave blank for the default)</label>\n  <input id=\"fen\" placeholder=\"English\"><input id=\"fes\" placeholder=\"Espa\u00f1ol\" style=\"margin-top:6px\"><input id=\"fht\" placeholder=\"Krey\u00f2l\" style=\"margin-top:6px\">\n  <button id=\"lsave\">Save</button><div id=\"lmsg2\"></div></div>\n <div class=\"card\"><h2>Promo slides (shown in the rotating window)</h2>\n  <label>Title \u2014 English (required)</label><input id=\"pten\" maxlength=\"80\"><label>Title \u2014 Espa\u00f1ol</label><input id=\"ptes\" maxlength=\"80\"><label>Title \u2014 Krey\u00f2l</label><input id=\"ptht\" maxlength=\"80\">\n  <label>Text \u2014 English</label><input id=\"pben\" maxlength=\"200\"><label>Text \u2014 Espa\u00f1ol</label><input id=\"pbes\" maxlength=\"200\"><label>Text \u2014 Krey\u00f2l</label><input id=\"pbht\" maxlength=\"200\">\n  <label>Image link (optional, must start with https://)</label><input id=\"pimg\" placeholder=\"https://\u2026\">\n  <div class=\"row\"><div><label>Seconds on screen (5\u201360)</label><input id=\"psec\" type=\"number\" value=\"10\"></div><div><label>&nbsp;</label></div></div>\n  <div class=\"row\"><div><label>Show from (optional)</label><input id=\"pfrom\" type=\"date\"></div><div><label>Show until (optional)</label><input id=\"pto\" type=\"date\"></div></div>\n  <button id=\"padd\">Add promo</button><div id=\"pamsg\"></div><div id=\"plist\"></div></div>\n <div class=\"card\"><h2>Tchala</h2>\n  <p style=\"margin:0 0 6px;color:var(--mist);font-size:13px\">Starts empty. Add entries from a source you trust, or paste many lines: <code>english | espa\u00f1ol | krey\u00f2l | 12 45 67</code> or <code>word = 12 45 67</code>.</p>\n  <div class=\"row\"><div><label>English</label><input id=\"ten\"></div><div><label>Espa\u00f1ol</label><input id=\"tes\"></div></div>\n  <div class=\"row\"><div><label>Krey\u00f2l</label><input id=\"tht\"></div><div><label>Numbers (2\u20134 digits, up to 8)</label><input id=\"tnum\" placeholder=\"12 45 67\"></div></div>\n  <label style=\"display:flex;gap:8px;align-items:center\"><input type=\"checkbox\" id=\"tfeat\" style=\"width:auto\"> Featured (shown first on the website and on the YouTube board)</label><button id=\"tadd\">Add entry</button><div id=\"tamsg\"></div>\n  <label>Bulk import (one entry per line)</label><textarea id=\"timp\" rows=\"4\"></textarea><button class=\"sec\" id=\"tbulk\">Import</button><div id=\"tbmsg\"></div>\n  <div id=\"tlist\"></div></div>\n <button class=\"sec\" id=\"out\">Lock</button>\n</div>\n<script>\nvar T='',$=function(i){return document.getElementById(i)};\nfunction ymdET(){return new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York'}).format(new Date())}\nfunction esc(s){return String(s).replace(/[&<>\"']/g,function(c){return({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'})[c]})}\nfunction msg(id,t,ok){$(id).innerHTML='<div class=\"msg '+(ok?'ok':'err')+'\">'+esc(t)+'</div>'}\nasync function api(p,m,b){var r=await fetch(p,{method:m||'GET',headers:{'Authorization':'Bearer '+T,'Content-Type':'application/json'},body:b?JSON.stringify(b):undefined});var j=await r.json().catch(function(){return{}});if(!r.ok)throw new Error(j.error||('HTTP '+r.status));return j}\nasync function list(){var d=$('ldt').value||ymdET();try{var j=await api('/admin/picks?date='+d);\n $('list').innerHTML=j.picks.length?j.picks.map(function(p){return '<div class=\"pk\"><b>'+esc(p.state)+' \u00b7 '+esc(p.game)+' \u00b7 '+esc(p.session)+'</b> \u00b7 '+esc(p.drawDate)+'<br>'+p.numbers.map(esc).join(' \u00b7 ')+' <small>('+esc(p.status)+(p.actual?', result '+esc(p.actual):'')+')</small>'+(p.note?'<br><small>'+esc(p.note)+'</small>':'')+\n  (p.status==='pending'?'<br><input id=\"vr'+esc(p.id)+'\" placeholder=\"Reason to void\" style=\"margin-top:6px\"> <button class=\"sec sm\" data-void=\"'+esc(p.id)+'\">Void</button>':'')+'</div>'}).join(''):'<p style=\"color:var(--mist)\">No picks for '+esc(d)+'.</p>'}catch(e){$('list').innerHTML='<div class=\"msg err\">'+esc(e.message)+'</div>'}}\nasync function unm(){try{var j=await api('/admin/credits/unmatched');$('unm').innerHTML=j.unmatched.length?j.unmatched.map(function(u){return '<div class=\"pk\">'+esc(new Date(u.at).toLocaleString())+' \u00b7 '+(u.amount/100).toFixed(2)+' '+esc(u.currency||'')+' \u00b7 ref <code>'+esc(u.ref||'none')+'</code></div>'}).join(''):'<span style=\"color:var(--mist)\">None \ud83d\udc4d</span>'}catch(e){$('unm').textContent=e.message}}\n$('go').onclick=async function(){T=$('tok').value.trim();try{await api('/admin/picks?date='+ymdET());$('login').classList.add('hide');$('app').classList.remove('hide');$('tok').value='';$('dt').value=ymdET();$('ldt').value=ymdET();list();unm();lload()}catch(e){T='';msg('lmsg',e.message==='unauthorized'?'Wrong admin token.':e.message)}};\n$('tok').addEventListener('keydown',function(e){if(e.key==='Enter')$('go').click()});\n$('post').onclick=async function(){var n=$('nums').value.split(/[\\s,;]+/).filter(Boolean);try{var p=await api('/admin/picks','POST',{state:$('st').value,game:$('gm').value,session:$('se').value,drawDate:$('dt').value,numbers:n,note:$('note').value});msg('pmsg','Posted: '+p.numbers.join(', ')+' for '+p.state+' '+p.session+' '+p.drawDate,true);$('nums').value='';$('note').value='';$('ldt').value=p.drawDate;list()}catch(e){msg('pmsg',e.message)}};\n$('prb').onclick=async function(){$('pro').textContent='\u2026';try{var j=await api('/admin/probe?path='+encodeURIComponent($('prp').value.trim()));$('pro').textContent='HTTP '+j.status+'\\n'+j.body}catch(e){$('pro').textContent=e.message}};\n$('reload').onclick=list;$('unr').onclick=unm;\n$('list').addEventListener('click',async function(e){var id=e.target.getAttribute('data-void');if(!id)return;var r=($('vr'+id).value||'').trim();if(!r){alert;return}try{await api('/admin/picks/'+id+'/void','POST',{reason:r});list()}catch(x){$('list').insertAdjacentHTML('afterbegin','<div class=\"msg err\">'+esc(x.message)+'</div>')}});\n$('grant').onclick=async function(){try{var j=await api('/admin/credits/grant','POST',{email:$('gem').value.trim(),credits:parseInt($('gcr').value,10)});msg('gmsg','Done. New balance: '+j.balance,true)}catch(e){msg('gmsg',e.message)}};\n\nasync function lload(){try{var j=(await api('/admin/live')).live;$('nysl').checked=j.nySlide!==false;var f=j.footer||{};$('fen').value=f.en||'';$('fes').value=f.es||'';$('fht').value=f.ht||'';\n $('plist').innerHTML=(j.promos||[]).map(function(p){return '<div class=\"pk\"><b>'+esc((p.title||{}).en||'')+'</b> <small>'+(p.active===false?'(off)':'(on)')+' \u00b7 '+esc(p.seconds)+'s'+(p.from?' \u00b7 from '+esc(p.from):'')+(p.to?' \u00b7 until '+esc(p.to):'')+'</small><br><button class=\"sec sm\" data-ptog=\"'+esc(p.id)+'\">Turn on/off</button> <button class=\"sec sm\" data-pdel=\"'+esc(p.id)+'\">Delete</button></div>'}).join('')||'<p style=\"color:var(--mist)\">No promos yet.</p>';\n var TL=j.tchala||[];$('tlist').innerHTML=(TL.length>200?'<p style=\"color:var(--mist)\">'+TL.length+' entries \u2014 showing the first 200.</p>':'')+TL.slice(0,200).map(function(t){return '<div class=\"pk\">'+esc((t.word||{}).en||(t.word||{}).ht||(t.word||{}).es||'')+' \u2192 '+t.numbers.map(esc).join(' ')+(t.featured?' \u2605':'')+' <button class=\"sec sm\" data-tfeat=\"'+esc(t.id)+'\">'+(t.featured?'Unfeature':'Feature')+'</button> <button class=\"sec sm\" data-tdel=\"'+esc(t.id)+'\">Delete</button></div>'}).join('')||'<p style=\"color:var(--mist)\">No Tchala entries yet.</p>'}catch(e){msg('lmsg2',e.message)}}\n$('lsave').onclick=async function(){try{await api('/admin/live/settings','POST',{nySlide:$('nysl').checked,footer:{en:$('fen').value,es:$('fes').value,ht:$('fht').value}});msg('lmsg2','Saved. The board picks it up within 20 seconds.',true)}catch(e){msg('lmsg2',e.message)}};\n$('padd').onclick=async function(){try{await api('/admin/live/promos','POST',{title:{en:$('pten').value,es:$('ptes').value,ht:$('ptht').value},body:{en:$('pben').value,es:$('pbes').value,ht:$('pbht').value},imageUrl:$('pimg').value.trim(),seconds:parseInt($('psec').value,10)||10,from:$('pfrom').value,to:$('pto').value});['pten','ptes','ptht','pben','pbes','pbht','pimg'].forEach(function(i){$(i).value=''});msg('pamsg','Promo added.',true);lload()}catch(e){msg('pamsg',e.message)}};\n$('tadd').onclick=async function(){try{await api('/admin/live/tchala','POST',{word:{en:$('ten').value,es:$('tes').value,ht:$('tht').value},numbers:$('tnum').value,featured:$('tfeat').checked});['ten','tes','tht','tnum'].forEach(function(i){$(i).value=''});msg('tamsg','Added.',true);lload()}catch(e){msg('tamsg',e.message)}};\n$('tbulk').onclick=async function(){try{var j=await api('/admin/live/tchala/import','POST',{text:$('timp').value});msg('tbmsg','Added '+j.added+'.'+(j.badLines&&j.badLines.length?' Skipped line(s): '+j.badLines.join(', '):''),!(j.badLines&&j.badLines.length));if(j.added)$('timp').value='';lload()}catch(e){msg('tbmsg',e.message)}};\n$('plist').addEventListener('click',async function(e){var t=e.target.getAttribute('data-ptog'),d=e.target.getAttribute('data-pdel');try{if(t)await api('/admin/live/promos/'+t+'/toggle','POST',{});if(d)await api('/admin/live/promos/'+d+'/delete','POST',{});lload()}catch(x){msg('pamsg',x.message)}});\n$('tlist').addEventListener('click',async function(e){var f=e.target.getAttribute('data-tfeat'),d=e.target.getAttribute('data-tdel');if(!d&&!f)return;try{if(f)await api('/admin/live/tchala/'+f+'/feature','POST',{});else await api('/admin/live/tchala/'+d+'/delete','POST',{});lload()}catch(x){msg('tamsg',x.message)}});\n$('out').onclick=function(){T='';$('app').classList.add('hide');$('login').classList.remove('hide')};\n</script></body></html>\n";
const LIVE_HTML = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>LottoNexa Live Board</title>\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<style>\n:root{--ink:#0A2024;--ink2:#0E2A2E;--teal:#12474D;--brass:#C9A15A;--gold2:#F2D58F;--mist:#9FB6B3;--paper:#F4EEDF}\n*{box-sizing:border-box}html,body{margin:0;height:100%;overflow:hidden;background:radial-gradient(120% 90% at 50% 20%,#14444A 0%,var(--ink) 70%);color:var(--paper);font-family:Inter,\"Segoe UI\",Arial,sans-serif}\n#stage{width:100vw;height:100vh;display:grid;grid-template-rows:7.2vh 1fr 7vh;gap:1.2vh;padding:1.2vh 1vw}\n.top{display:flex;align-items:center;justify-content:space-between;gap:1vw;background:linear-gradient(90deg,#0E2A2E,#143B40);border:1px solid rgba(201,161,90,.5);border-radius:1vh;padding:0 1.4vw}\n.logo{font-size:4vh;font-weight:900;letter-spacing:.05em}.logo b{color:var(--brass)}\n.tag{font-size:1.9vh;color:var(--mist);letter-spacing:.1em;flex:1;text-align:center}\n.lang{display:flex;gap:.3vw}.lang button{font:inherit;font-size:1.8vh;font-weight:800;padding:.5vh .8vw;border-radius:.6vh;border:1px solid var(--brass);background:transparent;color:var(--brass);cursor:pointer}\n.lang button.on{background:var(--brass);color:#1b1405}\n.clock{font-size:2.5vh;font-weight:700;color:var(--gold2);font-variant-numeric:tabular-nums;min-width:19vw;text-align:right}\n.body{display:grid;grid-template-columns:27.5vw minmax(0,1fr) 27.5vw;gap:1vw;min-height:0}\n.col{display:flex;flex-direction:column;gap:1vh;min-height:0}\n.panel{border-radius:1vh;overflow:hidden;border:1px solid rgba(201,161,90,.55);background:rgba(10,32,36,.85);display:flex;flex-direction:column;min-height:0}\n.panel h2{margin:0;padding:.5vh .8vw;font-size:2.2vh;letter-spacing:.1em;background:linear-gradient(90deg,#1B6B5E,#14504A);color:#fff;font-style:italic}\n.panel.b h2{background:linear-gradient(90deg,#1D4F8F,#163B6C)}.panel.r h2{background:linear-gradient(90deg,#9A2B2B,#6E1F1F)}\n.rows{flex:1;display:flex;flex-direction:column;justify-content:space-around;padding:.5vh .5vw;gap:.5vh}\n.row{display:grid;grid-template-columns:5.4vw minmax(0,1fr) minmax(0,1fr);align-items:center;gap:.4vw;background:var(--paper);border-radius:.7vh;padding:.45vh .5vw;color:var(--ink)}\n.tm{white-space:nowrap;font-size:1.6vh;font-weight:800;color:#35575B;font-style:italic;text-align:left;line-height:1.1}.tm i{display:block;font-size:1.25vh;font-style:normal;opacity:.7;font-weight:600}\n.grp{display:flex;gap:.25vw;justify-content:center}\n.dg{min-width:1.9vw;height:4.1vh;border-radius:.5vh;background:#fff;border:1px solid #c9c2ad;font-weight:900;font-size:3.3vh;display:flex;align-items:center;justify-content:center;color:#0A2024}\n.dg.e{color:#9aa;background:#ecebe3;font-size:2.4vh}\n.mid{display:flex;flex-direction:column;gap:1.2vh;min-height:0}\n.feat{flex:1.35;border-radius:1.2vh;border:1px solid rgba(201,161,90,.6);background:linear-gradient(180deg,rgba(18,71,77,.9),rgba(10,32,36,.95));display:flex;flex-direction:column;align-items:center;justify-content:center;gap:.9vh;padding:1vh}\n.feat small{font-size:1.9vh;color:var(--mist);letter-spacing:.2em}.feat .who{font-size:4.2vh;font-weight:900;color:var(--gold2);letter-spacing:.05em;text-align:center}\n.feat .sub{font-size:2.1vh;color:var(--paper)}\n.gl{display:flex;align-items:center;gap:1.2vw}.gl .gn{font-size:2.2vh;font-weight:800;letter-spacing:.08em;color:var(--brass);min-width:9vw;text-align:right}\n.balls{display:flex;gap:.9vw}\n.ball{width:9.2vh;height:9.2vh;border-radius:50%;background:radial-gradient(circle at 35% 30%,#fff,#e6e0cc 70%,#bdb599);color:var(--ink);font-weight:900;font-size:5.8vh;display:flex;align-items:center;justify-content:center;box-shadow:0 .8vh 2vh rgba(0,0,0,.45)}\n.ball.s{width:7.6vh;height:7.6vh;font-size:4.6vh}.ball.e{background:radial-gradient(circle at 35% 30%,#fff,#dfe3e0);color:#9aa;font-size:3.6vh}\n.pop .ball{animation:pop .7s cubic-bezier(.2,1.4,.4,1) both}.pop .ball:nth-child(2){animation-delay:.12s}.pop .ball:nth-child(3){animation-delay:.24s}.pop .ball:nth-child(4){animation-delay:.36s}\n@keyframes pop{from{transform:scale(.2) rotate(-90deg);opacity:0}to{transform:none;opacity:1}}\n.win{flex:1;border-radius:1.2vh;border:1px solid rgba(201,161,90,.6);background:linear-gradient(180deg,#143B40,#0A2024);padding:1.2vh 1vw;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:1vh;position:relative;overflow:hidden;min-height:0}\n.slide{width:100%;display:flex;flex-direction:column;align-items:center;gap:1vh;animation:fade .6s ease both}\n@keyframes fade{from{opacity:0;transform:translateY(1vh)}to{opacity:1;transform:none}}\n.hd{font-size:2.6vh;font-weight:900;letter-spacing:.08em;text-align:center}.hd b{color:var(--brass)}\n.two{display:flex;gap:2.4vw;align-items:flex-start;justify-content:center}.two>div{display:flex;flex-direction:column;align-items:center;gap:.8vh}\n.gt{font-size:2.3vh;font-weight:800;letter-spacing:.1em}.gt b{color:var(--brass)}.when{font-size:1.8vh;color:var(--mist)}\n.promo-img{max-width:100%;max-height:19vh;border-radius:1vh;object-fit:cover}\n.promo-t{font-size:3.6vh;font-weight:900;color:var(--gold2);text-align:center}.promo-b{font-size:2.3vh;text-align:center;max-width:90%;line-height:1.3}\n.tc{display:flex;align-items:center;justify-content:space-between;width:92%;background:rgba(244,238,223,.08);border-radius:.8vh;padding:.8vh 1vw;gap:1vw}\n.tc .w{font-size:2.5vh;font-weight:800}.tc .n{display:flex;gap:.5vw}.chip{background:var(--paper);color:var(--ink);font-weight:900;font-size:2.6vh;border-radius:.6vh;padding:.2vh .7vw}\n.dots{position:absolute;bottom:.6vh;display:flex;gap:.4vw}.dots i{width:.8vh;height:.8vh;border-radius:50%;background:rgba(255,255,255,.25)}.dots i.on{background:var(--brass)}\n.tick{display:flex;align-items:center;gap:1.2vw;background:linear-gradient(90deg,#0E2A2E,#143B40);border:1px solid rgba(201,161,90,.5);border-radius:1vh;padding:0 1.4vw;overflow:hidden}\n.tick .n{font-size:4.4vh;font-weight:900;color:var(--gold2);font-variant-numeric:tabular-nums;letter-spacing:.08em;white-space:nowrap}\n.tick .t{font-size:2.6vh;font-weight:700;letter-spacing:.04em;flex:1;animation:fade .6s ease both}\n.tick.vip{background:linear-gradient(90deg,#7a5a1d,#C9A15A);color:#1b1405}.tick.vip .t{font-weight:900}\n.tick .u{font-size:1.9vh;color:var(--mist);text-align:right;white-space:nowrap}.tick.vip .u{color:#2b2208}\n.disc{position:absolute;bottom:.1vh;left:1vw;font-size:1.05vh;color:#6f8a88}\n</style></head><body>\n<div id=\"stage\">\n <div class=\"top\"><div class=\"logo\">LOTTO<b>NEXA</b></div><div class=\"tag\" id=\"tag\"></div><div class=\"clock\" id=\"clock\"></div></div>\n <div class=\"body\"><div class=\"col\" id=\"L\"></div><div class=\"mid\"><div class=\"feat\" id=\"feat\"></div><div class=\"win\" id=\"win\"></div></div><div class=\"col\" id=\"R\"></div></div>\n <div class=\"tick\" id=\"tick\"><div class=\"n\" id=\"tn\">---</div><div class=\"t\" id=\"tt\"></div><div class=\"u\" id=\"tu\"></div></div>\n</div>\n<div class=\"disc\" id=\"disc\"></div>\n<script>\nvar LANGS=['en','es','ht'];\nvar Q=new URLSearchParams(location.search);\nvar lang=(Q.get('lang')||(function(){try{return localStorage.getItem('lottonexa_live_lang')}catch(e){return null}})()||'en').toLowerCase();if(LANGS.indexOf(lang)<0)lang='en';\nvar ST={NY:'NEW YORK',FL:'FLORIDA',GA:'GEORGIA',TN:'TENNESSEE',NJ:'NEW JERSEY',TX:'TEXAS'};\nvar T={\n en:{tag:'LIVE DAILY NUMBERS RESULTS',latest:'LATEST RESULT',wait:'Waiting for the next draw',nyhd:'NEW YORK <b>LOTTERY</b> RESULTS',draw:'draw',et:'ET',tchala:'TCHALA',tsub:'Traditional dream-number guide \u2014 entertainment only. Not a prediction.',\n  vip:'Want more? Get credits to unlock VIP: Pick Analyzer & Daily Top Picks',disc:'Informational only. Draws are random and nothing here predicts future draws. Play responsibly \u2014 1-800-GAMBLER.',\n  s:{morning:'Morning',midday:'Midday',day:'Day',evening:'Evening',night:'Night'},\n  m:['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'],st:ST},\n es:{tag:'RESULTADOS EN VIVO DE N\u00daMEROS DIARIOS',latest:'\u00daLTIMO RESULTADO',wait:'Esperando el pr\u00f3ximo sorteo',nyhd:'RESULTADOS DE LA LOTER\u00cdA DE <b>NEW YORK</b>',draw:'sorteo',et:'ET',tchala:'TCHALA',tsub:'Gu\u00eda tradicional de n\u00fameros de sue\u00f1os \u2014 solo entretenimiento. No es una predicci\u00f3n.',\n  vip:'\u00bfQuieres m\u00e1s? Consigue cr\u00e9ditos y desbloquea VIP: Analizador de Picks y Top Picks diarios',disc:'Solo informativo. Los sorteos son aleatorios y nada aqu\u00ed predice sorteos futuros. Juega con responsabilidad \u2014 1-800-GAMBLER.',\n  s:{morning:'Ma\u00f1ana',midday:'Mediod\u00eda',day:'D\u00eda',evening:'Tarde',night:'Noche'},\n  m:['ENE','FEB','MAR','ABR','MAY','JUN','JUL','AGO','SEP','OCT','NOV','DIC'],st:ST},\n ht:{tag:'REZILTA NIMEWO CHAK JOU AN DIREK',latest:'D\u00c8NYE REZILTA',wait:'N ap tann pwochen tiraj la',nyhd:'REZILTA LOTRI <b>NEW YORK</b>',draw:'tiraj',et:'ET',tchala:'TCHALA',tsub:'Gid tradisyon\u00e8l nimewo r\u00e8v \u2014 pou amizman s\u00e8lman. Se pa yon prediksyon.',\n  vip:'Ou vle plis? Achte kredi pou louvri VIP: Analiz\u00e8 Pick ak Pi bon Pick chak jou',disc:'Pou enf\u00f2masyon s\u00e8lman. Tiraj yo se hazard e anyen isit la pa prevwa tiraj k ap vini yo. Jwe ak responsabilite \u2014 1-800-GAMBLER.',\n  s:{morning:'Maten',midday:'Midi',day:'Jou',evening:'Asw\u00e8',night:'Nwit'},\n  m:['JAN','FEV','MAS','AVR','ME','JEN','JIY','OUT','SEP','OKT','NOV','DEZ'],st:ST}\n};\nvar GN={NY:['Numbers','Win 4'],FL:['Pick 3','Pick 4'],GA:['Cash 3','Cash 4'],TN:['Cash 3','Cash 4'],NJ:['Pick 3','Pick 4'],TX:['Pick 3','Daily 4']};\nvar COLS={L:[['TN','g'],['TX','b'],['NJ','r']],R:[['GA','g'],['FL','b'],['NY','r']]};\nvar $=function(i){return document.getElementById(i)};\nvar tr=function(){return T[lang]};\nvar cap=function(s){return s.charAt(0).toUpperCase()+s.slice(1)};\nvar esc=function(s){return String(s).replace(/[&<>\"']/g,function(c){return({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'})[c]})};\nvar ymdET=function(){return new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York'}).format(new Date())};\nvar D={},cfg={nySlide:true,footer:{},promos:[],tchala:[]},seen=null,featured=null,fkey='',tIdx=0,slideIdx=-1,slideTimer=null,tickPhase=0;\nfunction fmt(t){var h=Math.floor(t/60),m=t%60,ap=h>=12?'PM':'AM';h=h%12||12;return h+':'+(m<10?'0':'')+m+' '+ap;}\nfunction pick(o){return (o&&(o[lang]||o.en||o.ht||o.es))||'';}\nasync function nyBoard(){\n var slots=[{session:'midday',time:14*60+30,pick3:null,pick4:null},{session:'evening',time:22*60+30,pick3:null,pick4:null}];\n try{var r=await fetch('https://data.ny.gov/resource/hsys-3def.json?$order=draw_date%20DESC&$limit=1');var w=(await r.json())[0];\n  if(w&&String(w.draw_date).slice(0,10)===ymdET()){var g=function(v,n){v=String(v==null?'':v).replace(/\\D/g,'');return v.length===n?v:null};\n   slots[0].pick3=g(w.midday_daily,3);slots[0].pick4=g(w.midday_win_4,4);slots[1].pick3=g(w.evening_daily,3);slots[1].pick4=g(w.evening_win_4,4);}}catch(e){}\n return {slots:slots};}\nfunction cells(d,n){var h='';for(var i=0;i<n;i++)h+='<div class=\"dg'+(d?'':' e')+'\">'+(d?d[i]:'\u2014')+'</div>';return '<div class=\"grp\">'+h+'</div>';}\nfunction panel(code,cls){var s=D[code],t=tr(),rows='';\n (s?s.slots:[]).forEach(function(x){rows+='<div class=\"row\"><div class=\"tm\">'+fmt(x.time)+'<i>'+esc(t.s[x.session]||cap(x.session))+'</i></div>'+cells(x.pick3,3)+cells(x.pick4,4)+'</div>';});\n if(!rows)rows='<div class=\"row\"><div class=\"tm\">\u2014</div></div>';\n return '<div class=\"panel '+cls+'\" style=\"flex:'+(s?Math.max(s.slots.length,2)+0.7:2)+'\"><h2>'+t.st[code]+' &nbsp;<span style=\"font-size:1.4vh;opacity:.8;font-style:normal\">'+GN[code][0]+' \u00b7 '+GN[code][1]+' \u00b7 '+t.et+'</span></h2><div class=\"rows\">'+rows+'</div></div>';}\nfunction balls(d,n,small,pop){var h='';for(var i=0;i<n;i++)h+='<div class=\"ball'+(small?' s':'')+(d?'':' e')+'\">'+(d?d[i]:'\u2022')+'</div>';return '<div class=\"balls'+(pop?' pop':'')+'\">'+h+'</div>';}\nfunction renderFeat(){\n var t=tr(),f=featured,el=$('feat');\n if(!f){el.innerHTML='<small>'+t.latest+'</small><div class=\"who\">'+t.wait+'</div>';return;}\n var k=f.state+f.session+f.p3+f.p4,pop=k!==fkey;fkey=k;\n el.innerHTML='<small>'+t.latest+'</small><div class=\"who\">'+t.st[f.state]+'</div><div class=\"sub\">'+esc(t.s[f.session]||cap(f.session))+' \u00b7 '+fmt(f.time)+' '+t.et+'</div>'+\n  '<div class=\"gl\"><div class=\"gn\">'+GN[f.state][0].toUpperCase()+'</div>'+balls(f.p3,3,false,pop)+'</div><div class=\"gl\"><div class=\"gn\">'+GN[f.state][1].toUpperCase()+'</div>'+balls(f.p4,4,false,pop)+'</div>';\n}\n/* ---- rotating window: NY results / admin promos / Tchala ---- */\nfunction slides(){var a=[];if(cfg.nySlide!==false)a.push({k:'ny',sec:10});(cfg.promos||[]).forEach(function(p){a.push({k:'promo',p:p,sec:p.seconds||10});});if((cfg.tchala||[]).length)a.push({k:'tchala',sec:12});if(!a.length)a.push({k:'ny',sec:10});return a;}\nfunction slideHTML(s){var t=tr();\n if(s.k==='ny'){var ny=D.NY&&D.NY.slots||[],cur=null;ny.forEach(function(x){if(x.pick3||x.pick4)cur=x;});if(!cur)cur=ny[0]||{};\n  return '<div class=\"slide\"><div class=\"hd\">'+t.nyhd+'</div><div class=\"two\"><div><div class=\"gt\">NUMBERS</div>'+balls(cur.pick3,3,true)+'</div><div><div class=\"gt\">WIN <b>4</b></div>'+balls(cur.pick4,4,true)+'</div></div><div class=\"when\">'+(cur.session?esc(t.s[cur.session]||cap(cur.session))+' \u00b7 '+fmt(cur.time)+' '+t.et:'')+'</div></div>';}\n if(s.k==='promo'){var p=s.p;return '<div class=\"slide\">'+(p.imageUrl?'<img class=\"promo-img\" src=\"'+esc(p.imageUrl)+'\" alt=\"\">':'')+'<div class=\"promo-t\">'+esc(pick(p.title))+'</div><div class=\"promo-b\">'+esc(pick(p.body))+'</div></div>';}\n var all=cfg.tchala||[],fl=all.filter(function(x){return x.featured}),list=fl.length?fl:all,h='<div class=\"slide\"><div class=\"hd\">'+t.tchala+'</div><div class=\"when\" style=\"text-align:center\">'+t.tsub+'</div>';\n for(var i=0;i<3&&i<list.length;i++){var e=list[(tIdx+i)%list.length];h+='<div class=\"tc\"><div class=\"w\">'+esc(pick(e.word))+'</div><div class=\"n\">'+e.numbers.map(function(n){return '<span class=\"chip\">'+esc(n)+'</span>'}).join('')+'</div></div>';}\n tIdx=(tIdx+3)%Math.max(list.length,1);return h+'</div>';}\nfunction paintSlide(){var a=slides(),s=a[slideIdx];if(!s||s.k==='tchala'&&false)return;if(s.k==='tchala')return;var el=$('win');el.innerHTML=slideHTML(s)+(a.length>1?'<div class=\"dots\">'+a.map(function(_,i){return '<i class=\"'+(i===slideIdx?'on':'')+'\"></i>'}).join('')+'</div>':'');}\nfunction showSlide(){\n clearTimeout(slideTimer);var a=slides();slideIdx=(slideIdx+1)%a.length;var s=a[slideIdx],el=$('win');\n el.innerHTML=slideHTML(s)+(a.length>1?'<div class=\"dots\">'+a.map(function(_,i){return '<i class=\"'+(i===slideIdx?'on':'')+'\"></i>'}).join('')+'</div>':'');\n slideTimer=setTimeout(showSlide,(s.sec||10)*1000);}\n/* ---- footer bar: alternates the latest numbers with the VIP promotion ---- */\nfunction renderTick(){\n var t=tr(),bar=$('tick'),f=featured;\n if(tickPhase===1||!f){bar.className='tick vip';$('tn').textContent='VIP';$('tt').textContent=(cfg.footer&&cfg.footer[lang])||t.vip;}\n else{bar.className='tick';$('tn').textContent=(f.p3||'---')+'  \u00b7  '+(f.p4||'----');$('tt').textContent=t.st[f.state]+' \u00b7 '+GN[f.state][0]+' / '+GN[f.state][1]+' \u00b7 '+(t.s[f.session]||cap(f.session))+' \u00b7 '+fmt(f.time)+' '+t.et;}\n $('tu').textContent=location.host;}\nfunction renderAll(){var t=tr();document.documentElement.lang=lang;$('tag').textContent=t.tag;$('disc').textContent=t.disc;\n ['L','R'].forEach(function(c){$(c).innerHTML=COLS[c].map(function(p){return panel(p[0],p[1]);}).join('');});\n\n renderFeat();renderTick();tick();}\nfunction slotOf(st,session){var s=D[st];if(!s)return null;for(var i=0;i<s.slots.length;i++)if(s.slots[i].session===session)return s.slots[i];return null;}\nfunction mk(st,x){return {state:st,session:x.session,time:x.time,p3:x.pick3,p4:x.pick4};}\nasync function load(){\n var j;try{j=await (await fetch('/v1/board')).json();}catch(e){return;}\n try{cfg=await (await fetch('/v1/live-config')).json();}catch(e){}\n D=j.states||{};var srvNY=D.NY;D.NY=await nyBoard();\n if(srvNY)srvNY.slots.forEach(function(sl){var t=D.NY.slots.filter(function(x){return x.session===sl.session})[0];if(t){t.pick3=t.pick3||sl.pick3;t.pick4=t.pick4||sl.pick4;}});\n var cur={},fresh=[];\n Object.keys(D).forEach(function(s){D[s].slots.forEach(function(x){var key=s+x.session+(x.pick3||'')+(x.pick4||'');if(x.pick3||x.pick4){cur[key]=1;if(seen&&!seen[key])fresh.push(mk(s,x));}});});\n if(!seen&&j.latest){var l=j.latest,x=slotOf(l.state,l.session);if(x)featured=mk(l.state,x);}\n if(fresh.length){fresh.sort(function(a,b){return a.time-b.time});featured=fresh[fresh.length-1];}\n else if(featured){var x2=slotOf(featured.state,featured.session);if(x2)featured=mk(featured.state,x2);}\n seen=cur;renderAll();if(slideIdx>=0)paintSlide();}\nfunction tick(){var d=new Date(),t=tr(),p=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',day:'numeric',month:'numeric',year:'numeric'}).formatToParts(d),g={};p.forEach(function(x){g[x.type]=x.value});\n $('clock').textContent=g.day+' '+t.m[+g.month-1]+' '+g.year+'  '+d.toLocaleTimeString('en-GB',{timeZone:'America/New_York'});}\nsetInterval(tick,1000);setInterval(function(){tickPhase=1-tickPhase;renderTick();},7000);\nload();setInterval(load,20000);showSlide();\n</script></body></html>\n";
module.exports = { createApp, todayET };
if (require.main === module) {
  const app = createApp({ adminToken: process.env.ADMIN_TOKEN || '', rcSecret: process.env.RC_SECRET || '', allowedOrigin: process.env.ALLOWED_ORIGIN || '', freeVip: process.env.FREE_VIP === '1', stripeSecret: process.env.STRIPE_WEBHOOK_SECRET || '', usKey: process.env.USLOTTERY_API_KEY || '', requireLogin: process.env.REQUIRE_LOGIN === '1', creditPacks: (() => { try { const p = JSON.parse(process.env.CREDIT_PACKS || '[]'); return Array.isArray(p) ? p.filter(x => x && x.id && Number.isInteger(x.credits) && Number.isInteger(x.amount_cents) && /^https:\/\//.test(x.url || '')) : []; } catch (e) { return []; } })(), publicUrl: process.env.PUBLIC_URL || '', magayoKey: process.env.MAGAYO_KEY || '', magayoMonthlyLimit: +process.env.MAGAYO_MONTHLY_LIMIT || 950, dataFile: process.env.DATA_FILE || path.join(__dirname, 'data.json'), testVipIds: (process.env.TEST_VIP_IDS || '').split(',').map(x => x.trim()).filter(Boolean) });
  const port = +process.env.PORT || 8787;
  if (process.env.MAGAYO_KEY) { setInterval(() => app.collect().catch(e => console.error('collect', e.message)), 5 * 60000); app.collect().catch(() => {}); }
  http.createServer(app.handler).listen(port, () => console.log('LottoNexa API on :' + port + ' (put it behind HTTPS)'));
}
