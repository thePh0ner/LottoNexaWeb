// Tests for the DrawBoard Pick Analyzer engine.
// Runs against the engine exactly as shipped inside lottery-results.html (<script id="pick-engine">).
//   node pick-engine.test.js [path/to/lottery-results.html]
// No dependencies.
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const htmlPath = process.argv[2] || path.join(__dirname, '..', 'server', 'site', 'index.html');
const html = fs.readFileSync(htmlPath, 'utf8');
const m = /<script id="pick-engine">([\s\S]*?)<\/script>/.exec(html);
if (!m) { console.error('pick-engine script block not found in ' + htmlPath); process.exit(2); }
const mod = { exports: {} };
new Function('module', 'window', m[1]).call({}, mod, undefined);
const E = mod.exports;

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// ---- helpers ---------------------------------------------------------
function rec(state, family, session, date, digits) {
  const r = E.makeRecord({ state, family, session, date, digits, source: 'test' });
  assert.ok(r.record, 'bad fixture: ' + JSON.stringify(r));
  return r.record;
}
function addDays(date, n) {
  const d = new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10) + n));
  return d.toISOString().slice(0, 10);
}
function makeRng(seed) { return E.mulberry32(seed); }
function randomP3Series(n, seed, start, state, session) {
  const rng = makeRng(seed), out = [];
  for (let i = 0; i < n; i++) {
    const digits = [0, 0, 0].map(() => Math.floor(rng() * 10)).join('');
    out.push(rec(state || 'NY', 'pick3', session || 'evening', addDays(start || '2015-01-01', i), digits));
  }
  return out;
}

// ---- normalization ---------------------------------------------------
test('digits keep leading zeros', () => {
  assert.strictEqual(E.normalizeDigits('029', 3).value, '029');
  assert.strictEqual(E.normalizeDigits('0007', 4).value, '0007');
  assert.strictEqual(E.normalizeDigits('0-2-9', 3).value, '029');
  assert.strictEqual(E.normalizeDigits('0 2 9', 3).value, '029');
});
test('short digit strings are padded and flagged as repaired', () => {
  const r = E.normalizeDigits('29', 3);
  assert.strictEqual(r.value, '029'); assert.strictEqual(r.repaired, true);
  assert.strictEqual(E.normalizeDigits(7, 3).value, '007');
});
test('bad digit values are rejected', () => {
  ['', null, undefined, 'abc', '12345', '1.5', '-', '12a'].forEach(v => assert.strictEqual(E.normalizeDigits(v, 3), null, String(v)));
});
test('dates: accepted formats and real-calendar validation', () => {
  assert.strictEqual(E.normalizeDate('2026-11-25'), '2026-11-25');
  assert.strictEqual(E.normalizeDate('2026-11-25T00:00:00.000'), '2026-11-25');
  assert.strictEqual(E.normalizeDate('11/5/2026'), '2026-11-05');
  assert.strictEqual(E.normalizeDate('2026/1/2'), '2026-01-02');
  assert.strictEqual(E.normalizeDate('2026-02-30'), null);
  assert.strictEqual(E.normalizeDate('2023-02-29'), null);
  assert.strictEqual(E.normalizeDate('2024-02-29'), '2024-02-29');
  assert.strictEqual(E.normalizeDate('13/01/2026'), null);
  assert.strictEqual(E.normalizeDate('garbage'), null);
});
test('sessions and games normalize from common spellings', () => {
  assert.strictEqual(E.normalizeSession('Mid-day'), 'midday');
  assert.strictEqual(E.normalizeSession('EVE'), 'evening');
  assert.strictEqual(E.normalizeSession('Night'), 'night');
  assert.strictEqual(E.normalizeSession('Day'), 'day');
  assert.strictEqual(E.normalizeSession('Morning'), 'morning');
  assert.strictEqual(E.normalizeSession('lunch'), null);
  assert.strictEqual(E.normalizeFamily('Cash 3'), 'pick3');
  assert.strictEqual(E.normalizeFamily('Win 4'), 'pick4');
  assert.strictEqual(E.normalizeFamily('Daily 4'), 'pick4');
  assert.strictEqual(E.normalizeFamily('Numbers'), 'pick3');
  assert.strictEqual(E.normalizeFamily('Pick 2'), 'pick2');
  assert.strictEqual(E.normalizeFamily('Powerball'), null);
});
test('records get a unique id from state, game, session and date; wrong digit count rejected', () => {
  const r = E.makeRecord({ state: 'ny', family: 'Numbers', session: 'Midday', date: '2026-11-25', digits: '074' });
  assert.strictEqual(r.record.id, 'NY|pick3|midday|2026-11-25');
  assert.ok(E.makeRecord({ state: 'NY', family: 'pick4', session: 'midday', date: '2026-11-25', digits: '074' }).record, 'short value is repaired, not rejected');
  assert.ok(E.makeRecord({ state: 'NY', family: 'pick3', session: 'midday', date: '2026-11-25', digits: '0744' }).error);
  assert.ok(E.makeRecord({ state: 'NYC', family: 'pick3', session: 'midday', date: '2026-11-25', digits: '074' }).error);
});
test('store de-duplicates and flags conflicting results instead of overwriting', () => {
  const s = E.createStore();
  assert.strictEqual(s.add(rec('NY', 'pick3', 'midday', '2026-01-01', '123')), 'added');
  assert.strictEqual(s.add(rec('NY', 'pick3', 'midday', '2026-01-01', '123')), 'duplicate');
  assert.strictEqual(s.add(rec('NY', 'pick3', 'midday', '2026-01-01', '999')), 'conflict');
  assert.strictEqual(s.size(), 1);
  assert.strictEqual(s.records()[0].digits, '123');
  assert.strictEqual(s.conflicts().length, 1);
  assert.strictEqual(s.add(rec('NY', 'pick3', 'evening', '2026-01-01', '999')), 'added');
});

// ---- CSV import --------------------------------------------------------
test('CSV import: aliases, quotes, leading zeros as text, duplicates, rejects, repairs', () => {
  const csv = [
    'Draw Date,Session,Numbers',
    '2026-01-01,Midday,"0-2-9"',
    '2026-01-01,Midday,029',          // duplicate id
    '1/2/2026,Evening,007',
    '2026-01-03,Evening,7',           // repaired -> 007
    '2026-02-30,Evening,123',         // invalid date
    '2026-01-05,Lunch,123',           // invalid session
    '2026-01-06,Evening,12'           // repaired -> 012
  ].join('\n');
  const out = E.importCSV(csv, { state: 'FL', family: 'pick3' }, 'csv:test', 'now');
  assert.strictEqual(out.report.rows, 6 + 1);
  assert.strictEqual(out.report.accepted, 4);
  assert.strictEqual(out.report.duplicates, 1);
  assert.strictEqual(out.report.rejectedCount, 2);
  assert.strictEqual(out.report.repaired, 2);
  assert.deepStrictEqual(out.records.map(r => r.digits), ['029', '007', '007', '012']);
  assert.ok(out.records.every(r => r.state === 'FL' && r.family === 'pick3' && r.source === 'csv:test'));
});
test('CSV import: needs date + digits columns', () => {
  const out = E.importCSV('foo,bar\n1,2', {}, 's', 't');
  assert.strictEqual(out.records.length, 0);
  assert.ok(out.report.notes.length > 0);
});
test('CSV import reads state/game/session columns when present', () => {
  const csv = 'state,game,session,date,digits\nGA,Cash 3,Night,2026-03-01,"045"\nGA,Cash 4,Night,2026-03-01,"0045"';
  const out = E.importCSV(csv, {}, 's', 't');
  assert.deepStrictEqual(out.records.map(r => r.id), ['GA|pick3|night|2026-03-01', 'GA|pick4|night|2026-03-01']);
});
test('parseCSV handles quoted commas, escaped quotes and CRLF', () => {
  const rows = E.parseCSV('a,b\r\n"x,1","he said ""hi"""\r\n');
  assert.deepStrictEqual(rows, [['a', 'b'], ['x,1', 'he said "hi"']]);
});

// ---- Pick-2 extraction ---------------------------------------------------
test('Pick-2 extraction: Pick-3 last two, Pick-4 adjacent pairs, direct Pick-2', () => {
  const o = E.observationsFor;
  assert.deepStrictEqual(o(rec('NY', 'pick3', 'midday', '2026-01-01', '574'), 2), ['74']);
  assert.deepStrictEqual(o(rec('NY', 'pick3', 'midday', '2026-01-01', '029'), 2), ['29']);
  assert.deepStrictEqual(o(rec('NY', 'pick4', 'midday', '2026-01-01', '8146'), 2), ['81', '14', '46']);
  assert.deepStrictEqual(o(rec('NY', 'pick4', 'midday', '2026-01-01', '0007'), 2), ['00', '00', '07']);
  assert.deepStrictEqual(o(rec('FL', 'pick2', 'midday', '2026-01-01', '05'), 2), ['05']);
});
test('Pick-2 source toggles switch extraction on and off', () => {
  const p3 = rec('NY', 'pick3', 'midday', '2026-01-01', '574'), p4 = rec('NY', 'pick4', 'midday', '2026-01-01', '8146');
  assert.deepStrictEqual(E.observationsFor(p3, 2, { p2: true, p3: false, p4: true }), []);
  assert.deepStrictEqual(E.observationsFor(p4, 2, { p2: true, p3: true, p4: false }), []);
});
test('Pick-3 / Pick-4 models only take their own game', () => {
  const p3 = rec('NY', 'pick3', 'midday', '2026-01-01', '574'), p4 = rec('NY', 'pick4', 'midday', '2026-01-01', '8146');
  assert.deepStrictEqual(E.observationsFor(p3, 3), ['574']);
  assert.deepStrictEqual(E.observationsFor(p4, 3), []);
  assert.deepStrictEqual(E.observationsFor(p4, 4), ['8146']);
});

// ---- Mirror & reverse ---------------------------------------------------
test('mirror mapping 0-5 1-6 2-7 3-8 4-9 (spec examples)', () => {
  assert.strictEqual(E.mirrorKey('14'), '69');
  assert.strictEqual(E.mirrorKey('80'), '35');
  assert.strictEqual(E.mirrorKey('74'), '29');
  assert.strictEqual(E.mirrorKey('05'), '50');
  assert.strictEqual(E.mirrorKey(E.mirrorKey('37')), '37');
});
test('reverse examples keep leading zeros', () => {
  assert.strictEqual(E.reverseKey('21'), '12');
  assert.strictEqual(E.reverseKey('34'), '43');
  assert.strictEqual(E.reverseKey('80'), '08');
  assert.strictEqual(E.reverseKey('120'), '021');
  assert.strictEqual(E.mirrorReverseKey('14'), '96');
});
test('related keys', () => {
  assert.deepStrictEqual(E.relatedKeys('14'), { reverse: '41', mirror: '69', mirrorReverse: '96' });
});
test('family report groups a pair with its reverse, mirror and mirror-reverse', () => {
  const draws = [rec('NY', 'pick3', 'midday', '2026-01-01', '114'), rec('NY', 'pick3', 'midday', '2026-01-02', '141'), rec('NY', 'pick3', 'midday', '2026-01-03', '169'), rec('NY', 'pick3', 'midday', '2026-01-04', '196')];
  const fr = E.familyReport(draws, 2);
  const fam = fr.families.find(f => f.members.some(x => x.key === '14'));
  assert.deepStrictEqual(fam.members.map(x => x.key), ['14', '41', '69', '96']);
  assert.deepStrictEqual(fam.members.map(x => x.count), [1, 1, 1, 1]);
  assert.strictEqual(fam.total, 4);
  const sizes = fr.families.reduce((a, f) => a + f.members.length, 0);
  assert.strictEqual(sizes, 100, 'every pair belongs to exactly one family');
});
test('relationInfo reports counts for pair, reverse, mirror and mirror-reverse', () => {
  const draws = [rec('NY', 'pick3', 'midday', '2026-01-01', '114'), rec('NY', 'pick3', 'midday', '2026-01-02', '169'), rec('NY', 'pick3', 'midday', '2026-01-03', '114')];
  const info = E.relationInfo('14', E.keyCounts(draws, 2), 2);
  assert.deepStrictEqual(info.map(x => [x.label, x.key, x.count]), [['Pair', '14', 2], ['Reverse', '41', 0], ['Mirror', '69', 1], ['Mirror + reverse', '96', 0]]);
  assert.strictEqual(info[0].lastDate, '2026-01-03');
});

// ---- Model internals vs brute force -------------------------------------
test('incremental windows, gaps and repeats match a brute-force recomputation', () => {
  const draws = E.sortDraws(randomP3Series(400, 7));
  const model = E.feedModel(E.createModel(2), draws, undefined);
  const keys = draws.map(d => E.observationsFor(d, 2));
  assert.strictEqual(model.N, 400);
  for (const w of E.WINDOWS) {
    const expected = new Array(100).fill(0);
    keys.slice(-w).forEach(ks => ks.forEach(k => expected[+k]++));
    for (let i = 0; i < 100; i++) assert.strictEqual(model.win[w][i], expected[i], `window ${w} key ${i}`);
  }
  for (let i = 0; i < 100; i++) {
    const idx = []; keys.forEach((ks, n) => { if (ks.includes(E.toKey(i, 2))) idx.push(n); });
    assert.strictEqual(model.drawApp[i], idx.length);
    assert.strictEqual(model.lastIdx[i], idx.length ? idx[idx.length - 1] : -1);
    let rep = 0, gaps = 0; for (let j = 1; j < idx.length; j++) { gaps += idx[j] - idx[j - 1]; if (idx[j] - idx[j - 1] <= E.REPEAT_SPAN) rep++; }
    assert.strictEqual(model.repeat[i], rep, 'repeat ' + i);
    assert.strictEqual(model.sumGap[i], gaps, 'gap ' + i);
  }
});
test('calendar-day counts in the model match a brute-force count', () => {
  const draws = E.sortDraws(randomP3Series(500, 11));
  const model = E.feedModel(E.createModel(2), draws, undefined);
  for (const day of [1, 15, 31]) {
    const expected = new Array(100).fill(0); let n = 0;
    draws.forEach(d => { if (+d.date.slice(8, 10) === day) { expected[+d.digits.slice(1)]++; n++; } });
    assert.strictEqual(model.dayDraws[day], n);
    for (let i = 0; i < 100; i++) assert.strictEqual(model.dayCounts[day][i], expected[i]);
  }
});

// ---- Ranking -------------------------------------------------------------
test('every factor is normalized to 0-100', () => {
  const draws = E.sortDraws(randomP3Series(300, 3));
  const model = E.feedModel(E.createModel(2), draws);
  const fn = E.factorNorms(model, { window: 60, day: 15, cross: null });
  for (const f of E.FACTORS) {
    if (fn.inactive[f]) continue;
    let min = Infinity, max = -Infinity;
    fn.norms[f].forEach(v => { min = Math.min(min, v); max = Math.max(max, v); });
    assert.strictEqual(min, 0, f + ' min'); assert.strictEqual(max, 100, f + ' max');
  }
});
test('cross-state factor is inactive without other-state data and its weight is redistributed', () => {
  const draws = randomP3Series(300, 4);
  const r = E.rank(draws, [], { k: 2, targetDate: '2016-03-15', window: 60 });
  assert.ok(r.inactive.includes('cross'));
  assert.strictEqual(r.effectiveWeights.cross, 0);
  const sum = Object.values(r.effectiveWeights).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 100) < 1e-9, 'effective weights sum to 100, got ' + sum);
});
test('cross-state factor activates with other-state data and ignores same-or-later dates', () => {
  const main = randomP3Series(300, 5, '2015-01-01', 'NY');
  const other = randomP3Series(300, 6, '2015-01-01', 'FL');
  const r = E.rank(main, other, { k: 2, targetDate: '2015-06-01', window: 60 });
  assert.ok(!r.inactive.includes('cross'));
  assert.ok(r.crossDraws > 0 && r.crossDraws < 300, 'only draws before the target date count: ' + r.crossDraws);
  const before = other.filter(d => d.date < '2015-06-01').length;
  assert.strictEqual(r.crossDraws, before);
});
test('weighted score equals the manual weighted sum of normalized factors', () => {
  const draws = randomP3Series(250, 8);
  const w = { recent: 40, longterm: 10, calendar: 10, repeat: 20, mirror: 10, gap: 10, cross: 0 };
  const r = E.rank(draws, [], { k: 2, targetDate: '2016-02-10', window: 90, weights: w, n: 3 });
  const fn = r.factorNorms;
  const active = E.FACTORS.filter(f => !fn.inactive[f] && w[f] > 0), sumW = active.reduce((a, f) => a + w[f], 0);
  r.top.forEach(c => {
    const idx = +c.key; let manual = 0;
    active.forEach(f => { manual += w[f] / sumW * fn.norms[f][idx]; });
    assert.ok(Math.abs(manual - r.scores[idx]) < 1e-9);
    assert.ok(Math.abs(c.score - Math.round(manual * 100) / 100) < 1e-9);
  });
  assert.ok(r.top[0].score >= r.top[1].score && r.top[1].score >= r.top[2].score);
});
test('top-3 returns exactly three, ordered, with rank positions and required detail fields', () => {
  const draws = randomP3Series(300, 9);
  const r = E.rank(draws, [], { k: 2, targetDate: '2016-01-20', window: 60 });
  assert.strictEqual(r.top.length, 3);
  assert.deepStrictEqual(r.top.map(c => c.rank), [1, 2, 3]);
  const c = r.top[0];
  ['key', 'rank', 'score', 'recent', 'historical', 'calendar', 'lastDate', 'currentGap', 'mirror', 'reverse'].forEach(f => assert.ok(f in c, f));
  assert.strictEqual(c.mirror, E.mirrorKey(c.key)); assert.strictEqual(c.reverse, E.reverseKey(c.key));
  assert.strictEqual(c.key.length, 2);
});
test('a pair that dominates recent and long-term frequency ranks first', () => {
  const rng = makeRng(21), draws = [];
  for (let i = 0; i < 300; i++) {
    const hot = i % 3 === 0 || i > 280;
    const digits = hot ? '5' + '47' : [0, 1, 2].map(() => Math.floor(rng() * 10)).join('');
    draws.push(rec('NY', 'pick3', 'evening', addDays('2015-01-01', i), digits));
  }
  const r = E.rank(draws, [], { k: 2, targetDate: '2016-01-10', window: 30, weights: { recent: 50, longterm: 50, calendar: 0, repeat: 0, mirror: 0, gap: 0, cross: 0 } });
  assert.strictEqual(r.top[0].key, '47');
});
test('ties break deterministically by key', () => {
  const draws = [rec('NY', 'pick3', 'midday', '2026-01-01', '000')];
  const a = E.rank(draws, [], { k: 2, targetDate: '2026-01-02', window: 30 });
  const b = E.rank(draws, [], { k: 2, targetDate: '2026-01-02', window: 30 });
  assert.deepStrictEqual(a.top.map(c => c.key), b.top.map(c => c.key));
});
test('current gap counts draws since the last appearance', () => {
  const ds = [];
  ['000', '111', '222', '333'].forEach((d, i) => ds.push(rec('NY', 'pick3', 'midday', addDays('2026-01-01', i), d)));
  const r = E.rank(ds, [], { k: 2, targetDate: '2026-01-10', window: 30, n: 100 });
  const byKey = {}; r.top.forEach(c => byKey[c.key] = c);
  assert.strictEqual(byKey['00'].currentGap, 3);
  assert.strictEqual(byKey['33'].currentGap, 0);
  assert.strictEqual(byKey['99'].currentGap, null);
});
test('Pick-3 and Pick-4 ranking keep leading zeros', () => {
  const p3 = [rec('NY', 'pick3', 'midday', '2026-01-01', '007'), rec('NY', 'pick3', 'midday', '2026-01-02', '007'), rec('NY', 'pick3', 'midday', '2026-01-03', '123')];
  const r3 = E.rank(p3, [], { k: 3, targetDate: '2026-01-04', window: 30 });
  assert.strictEqual(r3.top[0].key.length, 3);
  assert.ok(r3.top.some(c => c.key === '007') || r3.top[0].key === '007');
  const p4 = [rec('NY', 'pick4', 'midday', '2026-01-01', '0042'), rec('NY', 'pick4', 'midday', '2026-01-02', '0042')];
  const r4 = E.rank(p4, [], { k: 4, targetDate: '2026-01-03', window: 30 });
  assert.strictEqual(r4.top[0].key, '0042');
});

// ---- Calendar-day patterns ---------------------------------------------
test('calendar-day patterns: counts, top 3, last date, average gap, draws analyzed', () => {
  const draws = [
    rec('NY', 'pick3', 'midday', '2026-01-05', '112'),   // 12
    rec('NY', 'pick3', 'midday', '2026-02-05', '212'),   // 12
    rec('NY', 'pick3', 'midday', '2026-03-05', '334'),   // 34
    rec('NY', 'pick3', 'midday', '2026-04-05', '212'),   // 12
    rec('NY', 'pick3', 'midday', '2026-04-06', '999'),   // 99 on the 6th
  ];
  const cp = E.calendarPatterns(draws, 2);
  const d5 = cp.find(x => x.day === 5), d6 = cp.find(x => x.day === 6), d7 = cp.find(x => x.day === 7);
  assert.strictEqual(d5.draws, 4);
  assert.strictEqual(d5.top[0].key, '12'); assert.strictEqual(d5.top[0].count, 3);
  assert.strictEqual(d5.top[0].lastDate, '2026-04-05');
  assert.strictEqual(d5.top[0].avgGap, 1.5);           // appearances at day-draw indices 0,1,3 -> (3-0)/2
  assert.strictEqual(d5.top[1].key, '34');
  assert.strictEqual(d6.draws, 1); assert.strictEqual(d6.top[0].key, '99');
  assert.strictEqual(d7.draws, 0); assert.strictEqual(d7.top.length, 0);
  assert.strictEqual(cp.length, 31);
});
test('calendar-day patterns count Pick-4 adjacent pairs', () => {
  const cp = E.calendarPatterns([rec('NY', 'pick4', 'evening', '2026-05-09', '8146')], 2);
  const d = cp.find(x => x.day === 9);
  assert.strictEqual(d.draws, 1); assert.strictEqual(d.observations, 3);
  assert.deepStrictEqual(d.top.map(t => t.key).sort(), ['14', '46', '81']);
});

// ---- Pick-3 / Pick-4 statistics -----------------------------------------
test('digit and position frequency', () => {
  const ds = [rec('NY', 'pick3', 'midday', '2026-01-01', '011'), rec('NY', 'pick3', 'midday', '2026-01-02', '010')];
  const s = E.digitStats(ds, 3);
  assert.strictEqual(s.overall[0], 3); assert.strictEqual(s.overall[1], 3);
  assert.strictEqual(s.byPosition[0][0], 2); assert.strictEqual(s.byPosition[1][1], 2); assert.strictEqual(s.byPosition[2][0], 1); assert.strictEqual(s.byPosition[2][1], 1);
});
test('repeated-digit patterns', () => {
  assert.strictEqual(E.patternName('123'), 'All different');
  assert.strictEqual(E.patternName('112'), 'One pair');
  assert.strictEqual(E.patternName('111'), 'Triple');
  assert.strictEqual(E.patternName('1234'), 'All different');
  assert.strictEqual(E.patternName('1123'), 'One pair');
  assert.strictEqual(E.patternName('1122'), 'Two pairs');
  assert.strictEqual(E.patternName('1112'), 'Triple');
  assert.strictEqual(E.patternName('1111'), 'Four of a kind');
});
test('straight vs boxed combinations', () => {
  const ds = [rec('NY', 'pick3', 'midday', '2026-01-01', '123'), rec('NY', 'pick3', 'midday', '2026-01-02', '321'), rec('NY', 'pick3', 'midday', '2026-01-03', '123')];
  const sb = E.straightBoxed(ds);
  assert.deepStrictEqual(sb.straight.map(x => [x.key, x.count]), [['123', 2], ['321', 1]]);
  assert.deepStrictEqual(sb.boxed.map(x => [x.key, x.count]), [['123', 3]]);
});
test('hot/cold digits use the recent window against expectation', () => {
  const ds = []; for (let i = 0; i < 20; i++) ds.push(rec('NY', 'pick3', 'midday', addDays('2026-01-01', i), i >= 10 ? '777' : '123'));
  const hc = E.hotCold(ds, 3, 10);
  assert.strictEqual(hc.windowDraws, 10);
  assert.strictEqual(hc.digits[7].recent, 30); assert.strictEqual(hc.digits[1].recent, 0);
  assert.strictEqual(hc.digits[7].expected, 3); assert.strictEqual(hc.digits[1].sinceLast, 10);
});
test('Pick-4 front/back pair relationships', () => {
  const ds = [rec('NY', 'pick4', 'midday', '2026-01-01', '1212'), rec('NY', 'pick4', 'midday', '2026-01-02', '1221'),
    rec('NY', 'pick4', 'midday', '2026-01-03', '1469'), rec('NY', 'pick4', 'midday', '2026-01-04', '1496'), rec('NY', 'pick4', 'midday', '2026-01-05', '1234')];
  const pr = E.pairRelationships(ds);
  assert.deepStrictEqual(pr, { draws: 5, repeat: 1, reverse: 1, mirror: 1, mirrorReverse: 1 });
});

// ---- Data completeness ---------------------------------------------------
test('coverage flags missing days in a daily stream', () => {
  const ds = [rec('GA', 'pick3', 'night', '2026-01-01', '123'), rec('GA', 'pick3', 'night', '2026-01-02', '123'), rec('GA', 'pick3', 'night', '2026-01-05', '123')];
  const c = E.coverage(ds)[0];
  assert.strictEqual(c.count, 3); assert.strictEqual(c.expected, 5); assert.strictEqual(c.missing, 2);
  assert.strictEqual(c.first, '2026-01-01'); assert.strictEqual(c.last, '2026-01-05');
});

// ---- Statistics ----------------------------------------------------------
test('binomial upper tail matches known values', () => {
  assert.ok(Math.abs(E.binomUpperTail(10, 0.5, 5) - 0.623046875) < 1e-12);
  assert.ok(Math.abs(E.binomUpperTail(10, 0.5, 10) - 1 / 1024) < 1e-12);
  assert.strictEqual(E.binomUpperTail(10, 0.5, 0), 1);
  assert.strictEqual(E.binomUpperTail(10, 0.5, 11), 0);
});

// ---- Backtesting ---------------------------------------------------------
const MODELS = [
  { name: 'Default', weights: E.DEFAULT_WEIGHTS, window: 60 },
  { name: 'Recent', weights: { recent: 100, longterm: 0, calendar: 0, repeat: 0, mirror: 0, gap: 0, cross: 0 }, window: 30 }
];

test('backtest: top-3 at every step equals a fresh ranking built from ONLY earlier draws', async () => {
  const draws = randomP3Series(260, 31);
  const res = await E.backtest(draws, [], { k: 2, warmup: 200, models: [MODELS[0]], mcRuns: 0 });
  assert.strictEqual(res.tests, 60);
  // Re-derive hits independently from truncated histories.
  let hits = 0;
  const sorted = E.sortDraws(draws);
  for (let i = 200; i < sorted.length; i++) {
    const r = E.rank(sorted.slice(0, i), [], { k: 2, targetDate: sorted[i].date, window: 60, weights: E.DEFAULT_WEIGHTS });
    if (r.top.some(c => c.key === sorted[i].digits.slice(1))) hits++;
  }
  assert.strictEqual(res.models[0].hits, hits);
});
test('backtest: changing FUTURE results never changes earlier predictions', async () => {
  const a = randomP3Series(300, 41), b = a.map(r => ({ ...r })), rng = makeRng(99);
  // Tamper with draws 260+ only (the last 40).
  for (let i = 260; i < 300; i++) b[i] = rec('NY', 'pick3', 'evening', b[i].date, String(Math.floor(rng() * 1000)).padStart(3, '0'));
  const ra = await E.backtest(a, [], { k: 2, warmup: 200, models: [MODELS[0]], mcRuns: 0, keepSteps: true });
  const rb = await E.backtest(b, [], { k: 2, warmup: 200, models: [MODELS[0]], mcRuns: 0, keepSteps: true });
  assert.strictEqual(ra.tests, 100);
  // Tests 0..59 predict draws 200..259 and may only use draws before them, so they must be identical.
  assert.deepStrictEqual(ra.models[0].steps.slice(0, 60), rb.models[0].steps.slice(0, 60));
  // Sanity: the tampered tail really is different, so the comparison above is meaningful.
  assert.notDeepStrictEqual(a.slice(260).map(r => r.digits), b.slice(260).map(r => r.digits));
});
test('backtest: reports tests, date range, baseline and how often the target was in the top 3', async () => {
  const draws = randomP3Series(500, 51, '2014-01-01');
  const res = await E.backtest(draws, [], { k: 2, warmup: 200, models: MODELS, mcRuns: 100 });
  assert.strictEqual(res.tests, 300);
  assert.strictEqual(res.firstDate, addDays('2014-01-01', 200)); assert.strictEqual(res.lastDate, addDays('2014-01-01', 499));
  assert.strictEqual(res.baselineRate, 0.03);
  assert.ok(Math.abs(res.expectedHits - 9) < 1e-9);
  res.models.forEach(m => { assert.ok(m.hits >= 0 && m.hits <= 300); assert.ok(m.pValue >= 0 && m.pValue <= 1); assert.strictEqual(m.tests, 300); });
  assert.ok(res.randomBaseline.meanHits > 4 && res.randomBaseline.meanHits < 14, 'random baseline mean ~9, got ' + res.randomBaseline.meanHits);
});
test('backtest on purely random draws shows no real edge (hit rate near 3%)', async () => {
  const draws = randomP3Series(3200, 61, '2010-01-01');
  const res = await E.backtest(draws, [], { k: 2, warmup: 200, models: [MODELS[0]], mcRuns: 0 });
  assert.strictEqual(res.tests, 3000);
  const rate = res.models[0].hitRate;
  assert.ok(rate > 0.02 && rate < 0.042, 'rate ' + rate);
});
test('backtest: deterministic for a given seed and honors maxTests', async () => {
  const draws = randomP3Series(450, 71);
  const a = await E.backtest(draws, [], { k: 2, warmup: 200, maxTests: 100, seed: 5, models: MODELS, mcRuns: 50 });
  const b = await E.backtest(draws, [], { k: 2, warmup: 200, maxTests: 100, seed: 5, models: MODELS, mcRuns: 50 });
  assert.strictEqual(a.tests, 100);
  assert.deepStrictEqual(a.models.map(m => m.hits), b.models.map(m => m.hits));
  assert.deepStrictEqual(a.randomBaseline, b.randomBaseline);
});
test('backtest: not enough history returns an explicit error, not fake numbers', async () => {
  const res = await E.backtest(randomP3Series(50, 81), [], { k: 2, warmup: 200, models: MODELS });
  assert.ok(res.error && !res.models);
});
test('backtest with cross-state data only uses earlier calendar dates', async () => {
  const main = randomP3Series(260, 91, '2015-01-01', 'NY'), other = randomP3Series(260, 92, '2015-01-01', 'FL');
  const withCross = await E.backtest(main, other, { k: 2, warmup: 200, models: [MODELS[0]], mcRuns: 0 });
  assert.ok(withCross.crossDraws === 260 && withCross.tests === 60);
  // Replace the other state's FUTURE (after the test window starts) and confirm the first test is unchanged.
  const other2 = other.map(r => ({ ...r }));
  for (let i = 230; i < 260; i++) other2[i] = rec('FL', 'pick3', 'evening', other2[i].date, '999');
  const r1 = await E.backtest(main.slice(0, 231), other, { k: 2, warmup: 200, models: [MODELS[0]], mcRuns: 0 });
  const r2 = await E.backtest(main.slice(0, 231), other2, { k: 2, warmup: 200, models: [MODELS[0]], mcRuns: 0 });
  assert.strictEqual(r1.models[0].hits, r2.models[0].hits, 'results from after the tested dates must not matter');
});
test('Pick-3 backtest baseline is 3/1000', async () => {
  const draws = randomP3Series(260, 101);
  const res = await E.backtest(draws, [], { k: 3, warmup: 200, models: [MODELS[0]], mcRuns: 20 });
  assert.strictEqual(res.baselineRate, 0.003);
});

// ---- runner --------------------------------------------------------------
(async () => {
  let pass = 0, fail = 0;
  for (const t of tests) {
    try { await t.fn(); pass++; console.log('  ok    ' + t.name); }
    catch (e) { fail++; console.log('  FAIL  ' + t.name + '\n        ' + (e && e.message ? e.message.split('\n')[0] : e)); }
  }
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
