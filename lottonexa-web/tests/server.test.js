'use strict';
const assert = require('assert'), http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const { createApp } = require('../server/server');
let pass = 0; const ok = (c, m) => { assert.ok(c, m); pass++; console.log('  ok  ', m); };
const TOKEN = 'test-admin-token-123456';
let clock = Date.parse('2026-12-14T15:00:00Z');            // Monday 10:00 ET
const rcUsers = { vipUser: { entitlements: { vip: { expires_date: '2027-01-01T00:00:00Z' } } }, lapsed: { entitlements: { vip: { expires_date: '2026-01-01T00:00:00Z' } } } };
const nyRows = {};                                         // date -> row for the stubbed NY feed
const fetchFn = async (url, init) => {
  if (String(url).includes('revenuecat.com')) {
    const id = decodeURIComponent(String(url).split('/').pop()); if (init.headers.Authorization !== 'Bearer rc-secret') return { ok: false, status: 401 };
    return rcUsers[id] ? { ok: true, json: async () => ({ subscriber: rcUsers[id] }) } : { ok: false, status: 404 };
  }
  const m = /date_trunc_ymd\(draw_date\)='([\d-]+)'/.exec(decodeURIComponent(url));
  return { ok: true, json: async () => (m && nyRows[m[1]] ? [nyRows[m[1]]] : []) };
};
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'db-')), 'd.json');
const app = createApp({ dataFile: file, adminToken: TOKEN, rcSecret: 'rc-secret', fetchFn, now: () => clock, allowedOrigin: 'https://site.example', testVipIds: ['appetize-test'] });
const srv = http.createServer(app.handler);
const req = (method, p, { body, admin, user, origin, full } = {}) => new Promise((res, rej) => {
  const r = http.request({ port: srv.address().port, method, path: p, headers: { 'Content-Type': 'application/json', ...(admin ? { Authorization: 'Bearer ' + TOKEN } : {}), ...(user ? { 'X-App-User-Id': user } : {}), ...(origin ? { Origin: origin } : {}) } }, resp => { let s = ''; resp.on('data', c => s += c); resp.on('end', () => res({ code: resp.statusCode, headers: resp.headers, body: s ? JSON.parse(s) : {} })); });
  r.on('error', rej); if (body) r.write(JSON.stringify(body)); r.end();
});
(async () => {
  await new Promise(r => srv.listen(0, r));
  assert.throws(() => createApp({ dataFile: file, adminToken: 'short' }), /ADMIN_TOKEN/); pass++; console.log('  ok   refuses to start without a strong admin token');
  ok((await req('POST', '/admin/picks', { body: {} })).code === 401, 'posting without the admin token is refused');
  const good = { state: 'NY', game: 'pick2', session: 'midday', drawDate: '2026-12-15', numbers: ['07', '58', '50'], note: 'test' };
  ok((await req('POST', '/admin/picks', { admin: true, body: { ...good, drawDate: '2026-12-13' } })).code === 400, 'past-dated picks are rejected');
  ok((await req('POST', '/admin/picks', { admin: true, body: { ...good, numbers: ['7'] } })).code === 400, 'wrong digit width rejected (leading zeros required)');
  ok((await req('POST', '/admin/picks', { admin: true, body: { ...good, numbers: [58] } })).code === 400, 'numbers must be strings so zeros survive');
  const p1 = await req('POST', '/admin/picks', { admin: true, body: good });
  ok(p1.code === 201 && p1.body.status === 'pending' && p1.body.createdAt === clock, 'valid pick stored with a server timestamp');
  ok((await req('GET', '/v1/picks?date=2026-12-15', { user: 'appetize-test' })).code === 200, 'allowlisted test user is accepted');
  ok((await req('GET', '/v1/picks?date=2026-12-15', { user: 'appetize-test2' })).code === 403, 'allowlist is exact-match only');
  const freeApp = createApp({ dataFile: file + '2', adminToken: TOKEN, fetchFn, now: () => clock, freeVip: true });
  const freeSrv = http.createServer(freeApp.handler); await new Promise(r => freeSrv.listen(0, r));
  const freeCode = await new Promise(res => http.get({ port: freeSrv.address().port, path: '/v1/picks?date=2026-12-15', headers: { 'X-App-User-Id': 'anyone123' } }, r => { r.resume(); res(r.statusCode); }));
  ok(freeCode === 200, 'FREE_VIP mode lets any valid id read picks'); freeSrv.close();
  // VIP gating
  ok((await req('GET', '/v1/picks?date=2026-12-15')).code === 403, 'no user id -> 403');
  ok((await req('GET', '/v1/picks?date=2026-12-15', { user: 'stranger' })).code === 403, 'unknown subscriber -> 403');
  ok((await req('GET', '/v1/picks?date=2026-12-15', { user: 'lapsed' })).code === 403, 'expired subscription -> 403');
  const vipView = await req('GET', '/v1/picks?date=2026-12-15', { user: 'vipUser' });
  ok(vipView.code === 200 && vipView.body.picks.length === 1 && vipView.body.picks[0].numbers[0] === '07', 'active VIP sees picks with leading zeros intact');
  // summary is public and honest before anything settles
  let s = (await req('GET', '/v1/picks/summary')).body;
  ok(s.settled === 0 && s.pending === 1 && /Too few/.test(s.verdict), 'summary with nothing settled makes no performance claim');
  // before draw day nothing settles
  ok(app._db().picks[0].status === 'pending', 'future draw stays pending');
  // draw happens; NY feed is stubbed with the result 4 07 -> last two digits of 407 = 07 (a hit)
  clock = Date.parse('2026-12-16T05:00:00Z');
  nyRows['2026-12-15'] = { draw_date: '2026-12-15T00:00:00.000', midday_daily: '407', evening_daily: '111', midday_win_4: '1234', evening_win_4: '5678' };
  s = (await req('GET', '/v1/picks/summary')).body;
  ok(s.settled === 1 && s.hits === 1, 'settles from the NY feed; Pick-2 scored on the last two digits of Pick-3 (407 -> 07)');
  ok(Math.abs(s.expectedHits - 0.03) < 1e-9, 'expected hits for 3 numbers of 100 = 0.03');
  ok(s.pValue > 0.029 && s.pValue < 0.031, 'p-value of one hit at p=0.03 is 0.03');
  ok(/Too few/.test(s.verdict), 'one settled pick still makes no success claim');
  // unreachable feed -> stays pending, never guessed
  clock = Date.parse('2026-12-16T15:00:00Z');
  const p2 = await req('POST', '/admin/picks', { admin: true, body: { ...good, state: 'FL', game: 'pick3', numbers: ['123'], drawDate: '2026-12-17' } });
  clock = Date.parse('2026-12-18T15:00:00Z');
  s = (await req('GET', '/v1/picks/summary')).body;
  ok(s.pending === 1 && s.settled === 1, 'FL pick with no imported result stays pending (no sample data)');
  // admin imports the real FL result (CSV keeps zeros); now settles as a miss
  const imp = await req('POST', '/admin/results', { admin: true, body: { csv: 'state,game,session,date,digits\nFL,pick3,midday,2026-12-17,045\nFL,pick3,midday,2026-12-17,045\nFL,pick3,midday,bad,1\n' } });
  ok(imp.body.added === 1 && imp.body.rejected.length === 1, 'import dedupes and rejects bad rows');
  s = (await req('GET', '/v1/picks/summary')).body;
  ok(s.settled === 2 && s.hits === 1, 'settles after import; 045 is not 123 (miss)');
  // cannot post for a draw whose result already exists
  ok((await req('POST', '/admin/picks', { admin: true, body: { ...good, state: 'FL', game: 'pick3', numbers: ['045'], drawDate: '2026-12-18' } })).code === 201, 'a different draw date is allowed');
  await req('POST', '/admin/results', { admin: true, body: { records: [{ state: 'FL', family: 'pick3', session: 'midday', date: '2026-12-18', digits: '045' }] } });
  ok((await req('POST', '/admin/picks', { admin: true, body: { ...good, state: 'FL', game: 'pick3', numbers: ['999'], drawDate: '2026-12-18' } })).code === 409, 'posting after the result exists is refused (no hindsight picks)');
  // void rules
  const settledId = p1.body.id;
  ok((await req('POST', '/admin/picks/' + settledId + '/void', { admin: true, body: { reason: 'x' } })).code === 409, 'a settled pick cannot be voided');
  const pend = app._db().picks.find(x => x.status === 'pending');
  ok((await req('POST', '/admin/picks/' + pend.id + '/void', { admin: true, body: {} })).code === 400, 'void needs a reason');
  ok((await req('POST', '/admin/picks/' + pend.id + '/void', { admin: true, body: { reason: 'posted by mistake' } })).code === 200, 'pending pick can be voided with a reason');
  s = (await req('GET', '/v1/picks/summary')).body;
  ok(s.voided === 1 && s.posted === app._db().picks.length, 'voided picks are still counted in the totals');
  ok(app._db().picks.filter(x => x.status === 'void').every(x => !('actual' in x) && !('hit' in x)), 'voided pick carries no result');
  ok(s.pValue !== null && s.pValue <= 1, 'p-value is a valid probability');
  // CORS: only the configured website origin may read from a browser
  ok((await req('GET', '/v1/picks/summary', { origin: 'https://site.example' })).headers['access-control-allow-origin'] === 'https://site.example', 'website origin is allowed');
  ok(!(await req('GET', '/v1/picks/summary', { origin: 'https://evil.example' })).headers['access-control-allow-origin'], 'other origins get no CORS header');
  ok((await req('OPTIONS', '/admin/picks', { origin: 'https://site.example' })).headers['access-control-allow-methods'] === 'GET', 'preflight never advertises POST (admin stays server-side)');
  // persistence
  const again = createApp({ dataFile: file, adminToken: TOKEN, rcSecret: 'rc-secret', fetchFn, now: () => clock });
  ok(again.summary().posted === s.posted, 'data survives a restart');
  srv.close(); console.log('\n' + pass + ' passed, 0 failed');
})().catch(e => { console.error('FAIL', e); process.exit(1); });
