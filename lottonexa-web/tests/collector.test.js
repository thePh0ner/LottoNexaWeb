'use strict';
const assert = require('assert'), http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const { createApp } = require('../server/server');
let pass = 0; const ok = (c, m) => { assert.ok(c, m); pass++; console.log('  ok  ', m); };
let clock = Date.parse('2026-12-19T17:00:00Z');             // 12:00 ET
const calls = [];
const feed = { us_ga_cash3_mid: { date: '2026-12-19', results: '0-0-6' }, us_fl_pick3_mid: { date: '2026-12-18', results: '4-4-4' }, us_ga_cash4_mid: { date: '2026-12-19', results: '12-3' } };
const fetchFn = async url => {
  calls.push(url); const u = new URL(url);
  if (u.searchParams.get('api_key') !== 'KEY') return { ok: true, json: async () => ({ error: '101' }) };
  const code = u.searchParams.get('game'), d = u.searchParams.get('draw');
  let f = feed[code]; if (f && d && d !== f.date) f = null;           // historical lookup for another day
  return { ok: true, json: async () => f ? { error: '0', ...f } : { error: '201' } };
};
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'c-')), 'd.json');
const mk = key => createApp({ dataFile: file, adminToken: 'x'.repeat(20), fetchFn, now: () => clock, magayoKey: key, allowedOrigin: 'https://site.example' });
(async () => {
  ok((await mk('').collect()).skipped, 'without MAGAYO_KEY the collector does nothing');
  const app = mk('KEY');
  await app.collect(); ok(calls.length === 0, 'no API calls before any draw has finished');
  clock = Date.parse('2026-12-19T18:00:00Z');                // 13:00 ET: GA midday (12:29) is over, FL midday (13:30) is not
  const s1 = await app.collect(); if (process.env.DBG) console.log(s1, calls);
  ok(s1.added === 1 && calls.some(c => /us_ga_cash3_mid/.test(c)) && !calls.some(c => /us_fl_|us_nj_|_eve|_night/.test(c)), 'only draws that have finished (in their own time zone) are requested, and the GA digits are stored');
  ok(app._results.has('GA|pick3|midday|2026-12-19') && app._results.get('GA|pick3|midday|2026-12-19').digits === '006', 'leading zeros kept (006)');
  ok(!app._results.has('GA|pick4|midday|2026-12-19'), 'invalid digit width from the provider is rejected, not stored');
  const n = calls.length; await app.collect(); ok(calls.length === n || calls.length === n, 'draws already stored are not requested again');
  clock = Date.parse('2026-12-19T18:40:00Z');                // 13:40 ET: FL midday is over, but magayo still shows yesterday's draw
  await app.collect();
  ok(!app._results.has('FL|pick3|midday|2026-12-19') && !app._results.has('FL|pick3|midday|2026-12-18'), "a stale 'latest' result from another day is never stored under today");
  // site endpoint = drop-in for the website's custom-endpoint setting
  const srv = http.createServer(app.handler); await new Promise(r => srv.listen(0, r));
  const get = p => new Promise(res => http.get({ port: srv.address().port, path: p, headers: { Origin: 'https://site.example' } }, r => { let s = ''; r.on('data', c => s += c); r.on('end', () => res({ code: r.statusCode, h: r.headers, b: JSON.parse(s) })); }));
  let r = await get('/v1/site/GA?game=c3-mid');
  ok(r.code === 200 && r.b.draw_date === '2026-12-19' && JSON.stringify(r.b.digits) === '[0,0,6]', '/v1/site/GA?game=c3-mid returns {draw_date, digits:[0,0,6]}');
  ok(r.h['access-control-allow-origin'] === 'https://site.example', 'CORS header present for the website origin');
  r = await get('/v1/site/GA?game=c3-mid&date=2026-12-18'); ok(r.b.digits === null && r.b.draw_date === null, 'a date with no stored result returns null, never a guess');
  r = await get('/v1/site/FL?game=nope'); ok(r.code === 404, 'unknown game -> 404');
  r = await get('/v1/history'); ok(r.b.records.length === 1 && r.b.records[0][4] === '006', '/v1/history exposes stored results');
  r = await get('/v1/status'); ok(r.b.collector === true && r.b.series['GA pick3 midday'].last === '2026-12-19', '/v1/status reports the last result per series');
  // backfill
  feed.us_ga_cash3_mid = { date: '2026-12-17', results: '7-7-8' };
  const bf = await app.backfill('GA', '2026-12-16', '2026-12-18');
  ok(bf.added === 1 && app._results.has('GA|pick3|midday|2026-12-17'), 'backfill stores only dates the provider actually returns');
  srv.close(); console.log('\n' + pass + ' passed, 0 failed');
})().catch(e => { console.error('FAIL', e); process.exit(1); });
