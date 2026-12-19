// Generated from lottery-results.html (<script id="pick-engine">). Pure JS, no DOM. Same file is used by the server.
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) { module.exports = api; }
  if (root) { root.PickEngine = api; }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  // =====================================================================
  // PICK ENGINE — pure analysis code (no DOM, no network).
  // Everything here works on plain "draw records":
  //   { id, state, family: 'pick2'|'pick3'|'pick4', session, date: 'YYYY-MM-DD', digits: '074', source, fetchedAt }
  // Digits are ALWAYS strings so leading zeros are never lost.
  // =====================================================================

  var FACTORS = ['recent', 'longterm', 'calendar', 'repeat', 'mirror', 'gap', 'cross'];
  var FACTOR_LABELS = {
    recent: 'Recent frequency', longterm: 'Long-term frequency', calendar: 'Calendar-day frequency',
    repeat: 'Repeated-pair frequency', mirror: 'Mirror / reverse', gap: 'Gap analysis', cross: 'Cross-state frequency'
  };
  var DEFAULT_WEIGHTS = { recent: 25, longterm: 20, calendar: 15, repeat: 15, mirror: 10, gap: 10, cross: 5 };
  var WINDOWS = [30, 60, 90, 180];
  var REL_WINDOW = 180;     // window used for the mirror/reverse factor
  var REPEAT_SPAN = 10;     // a "repeat" = same key again within this many draws of its previous appearance
  var GAP_CAP = 5;         // current gap is capped at this multiple of the key's average gap
  var TOP_N = 3;
  var SESSION_ORDER = { morning: 0, midday: 1, day: 2, evening: 3, night: 4 };
  var FAMILY_DIGITS = { pick2: 2, pick3: 3, pick4: 4 };
  var MIRROR = [5, 6, 7, 8, 9, 0, 1, 2, 3, 4];

  // ---------------------------------------------------------------------
  // Normalization & validation
  // ---------------------------------------------------------------------
  function normalizeDigits(raw, n) {
    if (raw === null || raw === undefined) return null;
    var s = String(raw).trim();
    if (s === '') return null;
    s = s.replace(/[\s,\-]/g, '');
    if (!/^\d+$/.test(s) || s.length > n) return null;
    return { value: s.padStart(n, '0'), repaired: s.length < n };
  }

  function normalizeDate(raw) {
    if (raw === null || raw === undefined) return null;
    var s = String(raw).trim(), mt, y, m, d;
    if ((mt = /^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})(?:[T ].*)?$/.exec(s))) { y = +mt[1]; m = +mt[2]; d = +mt[3]; }
    else if ((mt = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s))) { m = +mt[1]; d = +mt[2]; y = +mt[3]; } // US month/day/year
    else return null;
    var dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
    return y + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
  }

  function normalizeSession(raw) {
    if (raw === null || raw === undefined) return null;
    var s = String(raw).toLowerCase().replace(/[^a-z]/g, '');
    if (/^(morning|morn|mor|am)$/.test(s)) return 'morning';
    if (/^(midday|mid|midd|noon)$/.test(s)) return 'midday';
    if (/^day$/.test(s)) return 'day';
    if (/^(evening|eve|evn|pm)$/.test(s)) return 'evening';
    if (/^(night|nit|nite|late)$/.test(s)) return 'night';
    return null;
  }

  function normalizeFamily(raw) {
    if (raw === null || raw === undefined) return null;
    var s = String(raw).toLowerCase().replace(/[^a-z0-9]/g, '');
    if (/^(pick2|p2|cash2|daily2|2)$/.test(s)) return 'pick2';
    if (/^(pick3|p3|cash3|daily3|numbers|3)$/.test(s)) return 'pick3';
    if (/^(pick4|p4|cash4|daily4|win4|4)$/.test(s)) return 'pick4';
    return null;
  }

  function recordId(state, family, session, date) { return [state, family, session, date].join('|'); }

  // Build a validated record, or return {error}.
  function makeRecord(o) {
    var state = String(o.state || '').trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(state)) return { error: 'invalid state' };
    var family = normalizeFamily(o.family);
    if (!family) return { error: 'invalid game' };
    var session = normalizeSession(o.session);
    if (!session) return { error: 'invalid session' };
    var date = normalizeDate(o.date);
    if (!date) return { error: 'invalid date' };
    var dg = normalizeDigits(o.digits, FAMILY_DIGITS[family]);
    if (!dg) return { error: 'invalid digits' };
    return {
      record: {
        id: recordId(state, family, session, date), state: state, family: family, session: session, date: date,
        digits: dg.value, source: o.source || 'unknown', fetchedAt: o.fetchedAt || null
      },
      repaired: dg.repaired
    };
  }

  // De-duplicating store keyed by state|game|session|date.
  function createStore() {
    var map = new Map(), conflicts = [];
    return {
      add: function (rec) {
        var ex = map.get(rec.id);
        if (!ex) { map.set(rec.id, rec); return 'added'; }
        if (ex.digits === rec.digits) return 'duplicate';
        conflicts.push({ id: rec.id, kept: ex.digits, rejected: rec.digits, source: rec.source });
        return 'conflict';
      },
      removeWhere: function (fn) { var n = 0; map.forEach(function (v, k) { if (fn(v)) { map.delete(k); n++; } }); return n; },
      size: function () { return map.size; },
      records: function () { return Array.from(map.values()); },
      conflicts: function () { return conflicts.slice(); }
    };
  }

  // ---------------------------------------------------------------------
  // CSV import (pure): returns validated records plus an honest report.
  // ---------------------------------------------------------------------
  function parseCSV(text) {
    var rows = [], row = [], cur = '', inQ = false, i, c;
    text = String(text).replace(/^﻿/, '');
    for (i = 0; i < text.length; i++) {
      c = text[i];
      if (inQ) {
        if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else inQ = false; }
        else cur += c;
      } else if (c === '"') inQ = true;
      else if (c === ',') { row.push(cur); cur = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(cur); cur = '';
        if (row.length > 1 || row[0] !== '') rows.push(row);
        row = [];
      } else cur += c;
    }
    if (cur !== '' || row.length) { row.push(cur); if (row.length > 1 || row[0] !== '') rows.push(row); }
    return rows;
  }

  var HEADER_ALIASES = {
    state: ['state', 'st'], family: ['game', 'family', 'type', 'gametype'],
    session: ['session', 'draw', 'drawtime', 'time', 'drawsession'],
    date: ['date', 'drawdate', 'draw_date'], digits: ['digits', 'number', 'numbers', 'winningnumbers', 'winning_numbers', 'result', 'winning']
  };

  function importCSV(text, defaults, source, fetchedAt) {
    defaults = defaults || {};
    var rows = parseCSV(text);
    var report = { rows: 0, accepted: 0, duplicates: 0, conflicts: 0, repaired: 0, rejected: [], notes: [] };
    var records = [];
    if (rows.length < 2) { report.notes.push('File has no data rows.'); return { records: records, report: report }; }
    var head = rows[0].map(function (h) { return String(h).toLowerCase().replace(/[^a-z_]/g, ''); });
    var col = {};
    Object.keys(HEADER_ALIASES).forEach(function (k) {
      HEADER_ALIASES[k].forEach(function (a) {
        var idx = head.indexOf(a.replace(/[^a-z_]/g, ''));
        if (idx >= 0 && col[k] === undefined) col[k] = idx;
      });
    });
    if (col.date === undefined || col.digits === undefined) {
      report.notes.push('Header must include a date column and a digits/numbers column.');
      return { records: records, report: report };
    }
    var seen = new Set();
    for (var r = 1; r < rows.length; r++) {
      var row = rows[r];
      report.rows++;
      var made = makeRecord({
        state: col.state !== undefined ? row[col.state] : defaults.state,
        family: col.family !== undefined ? row[col.family] : defaults.family,
        session: col.session !== undefined ? row[col.session] : defaults.session,
        date: row[col.date], digits: row[col.digits], source: source, fetchedAt: fetchedAt
      });
      if (made.error) { if (report.rejected.length < 50) report.rejected.push({ row: r + 1, reason: made.error }); else report.notes.push('More rejected rows not listed.'); report.rejectedCount = (report.rejectedCount || 0) + 1; continue; }
      if (made.repaired) report.repaired++;
      if (seen.has(made.record.id)) { report.duplicates++; continue; }
      seen.add(made.record.id);
      records.push(made.record);
      report.accepted++;
    }
    report.rejectedCount = report.rejectedCount || 0;
    return { records: records, report: report };
  }

  // ---------------------------------------------------------------------
  // Draw ordering, observations, mirror & reverse
  // ---------------------------------------------------------------------
  function cmpDraw(a, b) {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    var sa = SESSION_ORDER[a.session], sb = SESSION_ORDER[b.session];
    sa = sa === undefined ? 9 : sa; sb = sb === undefined ? 9 : sb;
    if (sa !== sb) return sa - sb;
    if (a.state !== b.state) return a.state < b.state ? -1 : 1;
    return a.family < b.family ? -1 : (a.family > b.family ? 1 : 0);
  }
  function sortDraws(list) { return list.slice().sort(cmpDraw); }

  var DEFAULT_SRC = { p2: true, p3: true, p4: true };

  // Keys (strings of length k) a draw contributes to a k-digit model.
  function observationsFor(draw, k, src) {
    src = src || DEFAULT_SRC;
    var d = draw.digits;
    if (k === 2) {
      if (draw.family === 'pick2') return src.p2 ? [d] : [];
      if (draw.family === 'pick3') return src.p3 ? [d.slice(1)] : [];            // last two digits
      if (draw.family === 'pick4') return src.p4 ? [d.slice(0, 2), d.slice(1, 3), d.slice(2, 4)] : []; // adjacent pairs
      return [];
    }
    return draw.family === 'pick' + k ? [d] : [];
  }

  function toKey(i, k) { return String(i).padStart(k, '0'); }
  function reverseKey(key) { return key.split('').reverse().join(''); }
  function mirrorKey(key) { return key.split('').map(function (c) { return String(MIRROR[+c]); }).join(''); }
  function mirrorReverseKey(key) { return reverseKey(mirrorKey(key)); }
  function relatedKeys(key) {
    return { reverse: reverseKey(key), mirror: mirrorKey(key), mirrorReverse: mirrorReverseKey(key) };
  }

  var relCache = {};
  function relations(k) {
    if (relCache[k]) return relCache[k];
    var size = Math.pow(10, k), rev = new Int32Array(size), mir = new Int32Array(size), mr = new Int32Array(size);
    for (var i = 0; i < size; i++) {
      var key = toKey(i, k);
      rev[i] = parseInt(reverseKey(key), 10); mir[i] = parseInt(mirrorKey(key), 10); mr[i] = parseInt(mirrorReverseKey(key), 10);
    }
    return (relCache[k] = { rev: rev, mir: mir, mr: mr });
  }

  // ---------------------------------------------------------------------
  // Incremental model: feed draws chronologically, then ask for scores.
  // The same code serves live ranking and backtesting, so they cannot diverge.
  // ---------------------------------------------------------------------
  function createModel(k) {
    var size = Math.pow(10, k);
    var m = {
      k: k, size: size, N: 0, obs: 0,
      total: new Int32Array(size), drawApp: new Int32Array(size),
      lastIdx: new Int32Array(size).fill(-1), lastDate: new Array(size).fill(null),
      sumGap: new Float64Array(size), gapN: new Int32Array(size), repeat: new Int32Array(size),
      win: {}, dayCounts: [], dayDraws: new Int32Array(32), hist: []
    };
    WINDOWS.forEach(function (w) { m.win[w] = new Int32Array(size); });
    for (var d = 0; d < 32; d++) m.dayCounts.push(new Int32Array(size));

    m.observe = function (date, keys) {
      var i = m.N, day = parseInt(date.slice(8, 10), 10), idxs = [], seen = {}, j, x, w;
      for (j = 0; j < keys.length; j++) idxs.push(parseInt(keys[j], 10));
      m.hist.push(idxs);
      for (j = 0; j < idxs.length; j++) {
        x = idxs[j];
        m.total[x]++; m.dayCounts[day][x]++;
        for (w = 0; w < WINDOWS.length; w++) m.win[WINDOWS[w]][x]++;
        if (!seen[x]) {
          seen[x] = 1;
          var li = m.lastIdx[x];
          if (li >= 0) { var g = i - li; m.sumGap[x] += g; m.gapN[x]++; if (g <= REPEAT_SPAN) m.repeat[x]++; }
          m.lastIdx[x] = i; m.lastDate[x] = date; m.drawApp[x]++;
        }
      }
      for (w = 0; w < WINDOWS.length; w++) {
        var win = WINDOWS[w], out = i - win;
        if (out >= 0) { var old = m.hist[out]; for (j = 0; j < old.length; j++) m.win[win][old[j]]--; }
      }
      m.dayDraws[day]++; m.N++; m.obs += idxs.length;
    };
    return m;
  }

  function feedModel(m, draws, src) {
    for (var i = 0; i < draws.length; i++) {
      var keys = observationsFor(draws[i], m.k, src);
      if (keys.length) m.observe(draws[i].date, keys);
    }
    return m;
  }

  function minmax(arr) {
    var mn = Infinity, mx = -Infinity, i, out = new Float64Array(arr.length);
    for (i = 0; i < arr.length; i++) { if (arr[i] < mn) mn = arr[i]; if (arr[i] > mx) mx = arr[i]; }
    if (mx > mn) { var span = mx - mn; for (i = 0; i < arr.length; i++) out[i] = (arr[i] - mn) / span * 100; return { arr: out, flat: false }; }
    return { arr: out, flat: true };
  }

  // Normalized (0-100) factor arrays. A factor with no variance is "inactive" (it can't rank anything).
  function factorNorms(m, ctx) {
    var size = m.size, W = WINDOWS.indexOf(ctx.window) >= 0 ? ctx.window : 60;
    var day = ctx.day || 0, rec = m.win[W], relWin = m.win[REL_WINDOW], rel = relations(m.k);
    var cross = ctx.cross && ctx.cross.N > 0 ? ctx.cross : null;
    var raw = {}, i;
    FACTORS.forEach(function (f) { raw[f] = new Float64Array(size); });
    for (i = 0; i < size; i++) {
      raw.recent[i] = rec[i];
      raw.longterm[i] = m.total[i];
      raw.calendar[i] = day ? m.dayCounts[day][i] : 0;
      raw.repeat[i] = m.repeat[i];
      var a = rel.rev[i], b = rel.mir[i], c = rel.mr[i], s = 0;
      if (a !== i) s += relWin[a];
      if (b !== i && b !== a) s += relWin[b];
      if (c !== i && c !== a && c !== b) s += relWin[c];
      raw.mirror[i] = s;
      var cg = m.lastIdx[i] < 0 ? m.N : (m.N - 1 - m.lastIdx[i]);
      var expGap = m.N / Math.max(1, m.drawApp[i]);
      raw.gap[i] = expGap > 0 ? Math.min(GAP_CAP, cg / expGap) : 0;
      raw.cross[i] = cross ? cross.total[i] : 0;
    }
    var norms = {}, inactive = {};
    FACTORS.forEach(function (f) {
      var r = minmax(raw[f]);
      norms[f] = r.arr;
      inactive[f] = r.flat || (f === 'cross' && !cross);
    });
    return { norms: norms, raw: raw, inactive: inactive, window: W, day: day };
  }

  function combine(fn, weights) {
    var size = fn.norms.recent.length, scores = new Float64Array(size), used = {}, sumW = 0, i;
    FACTORS.forEach(function (f) {
      var w = Math.max(0, +weights[f] || 0);
      if (!fn.inactive[f] && w > 0) { used[f] = w; sumW += w; }
    });
    if (sumW > 0) {
      FACTORS.forEach(function (f) {
        if (!used[f]) return;
        var w = used[f] / sumW, arr = fn.norms[f];
        for (i = 0; i < size; i++) scores[i] += w * arr[i];
      });
    }
    var effective = {};
    FACTORS.forEach(function (f) { effective[f] = used[f] ? used[f] / sumW * 100 : 0; });
    return { scores: scores, effectiveWeights: effective };
  }

  function topN(scores, n) {
    var best = [];
    for (var i = 0; i < scores.length; i++) {
      var s = scores[i];
      if (best.length < n || s > best[best.length - 1].s) {
        var pos = best.length;
        while (pos > 0 && best[pos - 1].s < s) pos--;
        best.splice(pos, 0, { i: i, s: s });
        if (best.length > n) best.pop();
      }
    }
    return best.map(function (b) { return b.i; });
  }

  function round(x, d) { var p = Math.pow(10, d); return Math.round(x * p) / p; }

  function describeCandidate(m, idx, fn, scores, rank) {
    var key = toKey(idx, m.k), rel = relations(m.k), W = fn.window, day = fn.day;
    var out = {
      rank: rank, key: key, score: round(scores[idx], 2),
      factors: {},
      recent: m.win[W][idx], historical: m.total[idx], calendar: day ? m.dayCounts[day][idx] : 0,
      lastDate: m.lastDate[idx],
      currentGap: m.lastIdx[idx] < 0 ? null : m.N - 1 - m.lastIdx[idx],
      avgGap: m.gapN[idx] ? round(m.sumGap[idx] / m.gapN[idx], 1) : null,
      repeats: m.repeat[idx],
      mirror: toKey(rel.mir[idx], m.k), mirrorCount: m.total[rel.mir[idx]],
      reverse: toKey(rel.rev[idx], m.k), reverseCount: m.total[rel.rev[idx]],
      windows: {}
    };
    FACTORS.forEach(function (f) { out.factors[f] = round(fn.norms[f][idx], 1); });
    WINDOWS.forEach(function (w) { out.windows[w] = m.win[w][idx]; });
    return out;
  }

  // Build a model from history and rank candidates for a target date.
  //   opts: { k, src, weights, window, targetDate:'YYYY-MM-DD', n }
  function rank(draws, crossDraws, opts) {
    var k = opts.k, src = opts.src || DEFAULT_SRC, weights = opts.weights || DEFAULT_WEIGHTS;
    var m = feedModel(createModel(k), sortDraws(draws), src), cm = null;
    var target = opts.targetDate || '';
    if (crossDraws && crossDraws.length) {
      var cd = sortDraws(crossDraws.filter(function (d) { return !target || d.date < target; }));
      cm = feedModel(createModel(k), cd, src);
      if (cm.N === 0) cm = null;
    }
    var day = target ? parseInt(target.slice(8, 10), 10) : 0;
    var fn = factorNorms(m, { window: opts.window || 60, day: day, cross: cm });
    var comb = combine(fn, weights);
    var idxs = topN(comb.scores, opts.n || TOP_N);
    return {
      model: m, factorNorms: fn, scores: comb.scores, effectiveWeights: comb.effectiveWeights,
      inactive: FACTORS.filter(function (f) { return fn.inactive[f]; }),
      draws: m.N, observations: m.obs, crossDraws: cm ? cm.N : 0,
      top: idxs.map(function (ix, r) { return describeCandidate(m, ix, fn, comb.scores, r + 1); })
    };
  }

  // Full per-key table for the UI (rank order), built from an existing rank() result.
  function rankedTable(res, limit) {
    var m = res.model, idxs = topN(res.scores, limit || m.size);
    return idxs.map(function (ix, r) { return describeCandidate(m, ix, res.factorNorms, res.scores, r + 1); });
  }

  // ---------------------------------------------------------------------
  // Calendar-day patterns
  // ---------------------------------------------------------------------
  function calendarPatterns(draws, k, src) {
    var byDay = {}, out = [], day;
    sortDraws(draws).forEach(function (d) {
      var keys = observationsFor(d, k, src);
      if (!keys.length) return;
      var dd = parseInt(d.date.slice(8, 10), 10);
      (byDay[dd] = byDay[dd] || []).push({ date: d.date, keys: keys });
    });
    for (day = 1; day <= 31; day++) {
      var list = byDay[day] || [], counts = {}, idxs = {}, last = {}, observations = 0;
      list.forEach(function (e, i) {
        var u = {};
        e.keys.forEach(function (key) { counts[key] = (counts[key] || 0) + 1; observations++; u[key] = 1; });
        Object.keys(u).forEach(function (key) { (idxs[key] = idxs[key] || []).push(i); last[key] = e.date; });
      });
      var keys = Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a] || (a < b ? -1 : 1); });
      out.push({
        day: day, draws: list.length, observations: observations, distinct: keys.length,
        top: keys.slice(0, TOP_N).map(function (key) {
          var ix = idxs[key];
          return {
            key: key, count: counts[key], lastDate: last[key],
            avgGap: ix.length > 1 ? round((ix[ix.length - 1] - ix[0]) / (ix.length - 1), 1) : null
          };
        })
      });
    }
    return out;
  }

  // ---------------------------------------------------------------------
  // Mirror & reverse
  // ---------------------------------------------------------------------
  function keyCounts(draws, k, src) {
    var counts = {}, last = {}, obs = 0;
    sortDraws(draws).forEach(function (d) {
      observationsFor(d, k, src).forEach(function (key) { counts[key] = (counts[key] || 0) + 1; last[key] = d.date; obs++; });
    });
    return { counts: counts, last: last, observations: obs };
  }

  function relationInfo(key, kc, k) {
    var rel = relatedKeys(key), size = Math.pow(10, k), avg = kc.observations / size;
    function entry(label, kk) {
      var c = kc.counts[kk] || 0;
      return { label: label, key: kk, count: c, lastDate: kc.last[kk] || null, ratio: avg > 0 ? round(c / avg, 2) : null };
    }
    return [entry('Pair', key), entry('Reverse', rel.reverse), entry('Mirror', rel.mirror), entry('Mirror + reverse', rel.mirrorReverse)];
  }

  function familyReport(draws, k, src) {
    var kc = keyCounts(draws, k, src), fams = {}, size = Math.pow(10, k), avg = kc.observations / size;
    for (var i = 0; i < size; i++) {
      var key = toKey(i, k), r = relatedKeys(key);
      var set = [key, r.reverse, r.mirror, r.mirrorReverse];
      var canon = set.slice().sort()[0];
      if (!fams[canon]) {
        var members = Array.from(new Set(set)).sort();
        fams[canon] = { id: canon, members: members.map(function (mk) { return { key: mk, count: kc.counts[mk] || 0, lastDate: kc.last[mk] || null }; }), total: 0 };
        fams[canon].total = fams[canon].members.reduce(function (a, b) { return a + b.count; }, 0);
        fams[canon].perKeyAvg = fams[canon].members.length ? fams[canon].total / fams[canon].members.length : 0;
        fams[canon].ratio = avg > 0 ? round(fams[canon].perKeyAvg / avg, 2) : null;
      }
    }
    var list = Object.keys(fams).map(function (c) { return fams[c]; });
    list.sort(function (a, b) { return b.perKeyAvg - a.perKeyAvg || (a.id < b.id ? -1 : 1); });
    return { families: list, counts: kc, avgPerKey: avg };
  }

  // ---------------------------------------------------------------------
  // Pick-3 / Pick-4 descriptive statistics
  // ---------------------------------------------------------------------
  function digitStats(draws, k) {
    var overall = new Array(10).fill(0), pos = [], total = 0, p, i;
    for (p = 0; p < k; p++) pos.push(new Array(10).fill(0));
    draws.forEach(function (d) {
      for (i = 0; i < k; i++) { var v = +d.digits[i]; overall[v]++; pos[i][v]++; }
      total++;
    });
    return { overall: overall, byPosition: pos, draws: total };
  }

  function patternName(digits) {
    var c = {}, ds = digits.split('');
    ds.forEach(function (x) { c[x] = (c[x] || 0) + 1; });
    var shape = Object.keys(c).map(function (x) { return c[x]; }).sort(function (a, b) { return b - a; }).join('');
    var names = { '111': 'All different', '21': 'One pair', '3': 'Triple', '1111': 'All different', '211': 'One pair', '22': 'Two pairs', '31': 'Triple', '4': 'Four of a kind' };
    return names[shape] || shape;
  }

  function patternStats(draws) {
    var out = {};
    draws.forEach(function (d) { var n = patternName(d.digits); out[n] = (out[n] || 0) + 1; });
    return out;
  }

  function straightBoxed(draws) {
    var straight = {}, boxed = {}, slast = {}, blast = {};
    sortDraws(draws).forEach(function (d) {
      straight[d.digits] = (straight[d.digits] || 0) + 1; slast[d.digits] = d.date;
      var bx = d.digits.split('').sort().join('');
      boxed[bx] = (boxed[bx] || 0) + 1; blast[bx] = d.date;
    });
    function toList(counts, last) {
      return Object.keys(counts).map(function (key) { return { key: key, count: counts[key], lastDate: last[key] }; })
        .sort(function (a, b) { return b.count - a.count || (a.key < b.key ? -1 : 1); });
    }
    return { straight: toList(straight, slast), boxed: toList(boxed, blast) };
  }

  function hotCold(draws, k, windowN) {
    var sorted = sortDraws(draws), recent = sorted.slice(-windowN), cnt = new Array(10).fill(0), lastIdx = new Array(10).fill(-1);
    recent.forEach(function (d) { for (var i = 0; i < k; i++) cnt[+d.digits[i]]++; });
    sorted.forEach(function (d, idx) { for (var i = 0; i < k; i++) lastIdx[+d.digits[i]] = idx; });
    var expected = recent.length * k / 10;
    var digits = cnt.map(function (c, dg) {
      return { digit: dg, recent: c, expected: round(expected, 1), sinceLast: lastIdx[dg] < 0 ? null : sorted.length - 1 - lastIdx[dg] };
    });
    return { digits: digits, windowDraws: recent.length };
  }

  // Pick-4 front pair vs back pair relationships.
  function pairRelationships(draws) {
    var out = { draws: 0, repeat: 0, reverse: 0, mirror: 0, mirrorReverse: 0 };
    draws.forEach(function (d) {
      if (d.family !== 'pick4') return;
      var f = d.digits.slice(0, 2), b = d.digits.slice(2, 4), r = relatedKeys(f);
      out.draws++;
      if (f === b) out.repeat++;
      else if (r.reverse === b) out.reverse++;
      else if (r.mirror === b) out.mirror++;
      else if (r.mirrorReverse === b) out.mirrorReverse++;
    });
    return out;
  }

  // ---------------------------------------------------------------------
  // Data completeness (daily games: one draw per session per day)
  // ---------------------------------------------------------------------
  function dayNumber(date) { return Math.round(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10)) / 86400000); }

  function coverage(records) {
    var streams = {};
    records.forEach(function (r) {
      var key = [r.state, r.family, r.session].join('|');
      var s = streams[key] || (streams[key] = { state: r.state, family: r.family, session: r.session, count: 0, first: r.date, last: r.date, sources: {}, fetchedAt: null });
      s.count++;
      if (r.date < s.first) s.first = r.date;
      if (r.date > s.last) s.last = r.date;
      s.sources[r.source] = 1;
      if (r.fetchedAt && (!s.fetchedAt || r.fetchedAt > s.fetchedAt)) s.fetchedAt = r.fetchedAt;
    });
    return Object.keys(streams).map(function (k) {
      var s = streams[k];
      s.expected = dayNumber(s.last) - dayNumber(s.first) + 1;
      s.missing = Math.max(0, s.expected - s.count);
      s.pct = s.expected ? round(s.count / s.expected * 100, 1) : 100;
      s.sources = Object.keys(s.sources);
      return s;
    }).sort(function (a, b) { return a.state < b.state ? -1 : a.state > b.state ? 1 : (a.family < b.family ? -1 : a.family > b.family ? 1 : (SESSION_ORDER[a.session] - SESSION_ORDER[b.session])); });
  }

  // ---------------------------------------------------------------------
  // Statistics helpers
  // ---------------------------------------------------------------------
  function binomUpperTail(n, p, x) { // P(X >= x), X ~ Binomial(n, p)
    if (x <= 0) return 1;
    if (x > n) return 0;
    if (p <= 0) return 0;
    if (p >= 1) return 1;
    var lf = new Float64Array(n + 1), i, sum = 0;
    for (i = 2; i <= n; i++) lf[i] = lf[i - 1] + Math.log(i);
    var lp = Math.log(p), lq = Math.log(1 - p);
    for (var j = x; j <= n; j++) sum += Math.exp(lf[n] - lf[j] - lf[n - j] + j * lp + (n - j) * lq);
    return Math.min(1, sum);
  }

  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      var t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  // ---------------------------------------------------------------------
  // Backtesting — strictly chronological. For every tested draw the model has seen ONLY earlier draws.
  //   opts: { k, src, warmup, maxTests, seed, mcRuns, models:[{name, weights, window}], yieldEvery, onProgress }
  // ---------------------------------------------------------------------
  function targetKey(draw, k) { return draw.digits.slice(draw.digits.length - k); } // pairs: last two digits of the draw

  async function backtest(draws, crossDraws, opts) {
    var k = opts.k, src = opts.src || DEFAULT_SRC, models = opts.models, warm = opts.warmup === undefined ? 200 : opts.warmup;
    var yieldEvery = opts.yieldEvery || 0;
    var main = sortDraws(draws).filter(function (d) { return observationsFor(d, k, src).length > 0; });
    var cross = sortDraws(crossDraws || []).filter(function (d) { return observationsFor(d, k, src).length > 0; });
    var start = Math.max(warm, opts.maxTests ? main.length - opts.maxTests : 0);
    var size = Math.pow(10, k), pHit = Math.min(1, TOP_N / size);
    if (main.length <= start) return { error: 'Not enough history: ' + main.length + ' draws available, ' + warm + ' needed as warm-up before the first test.', draws: main.length };

    var m = createModel(k), cm = createModel(k), cp = 0, tests = 0, mi, r;
    var res = models.map(function (mod) { return { name: mod.name, weights: mod.weights, window: mod.window, hits: 0, cum: [], steps: [] }; });
    var rng = mulberry32(opts.seed || 20260101), mc = opts.mcRuns === undefined ? 200 : opts.mcRuns, mcHits = new Int32Array(mc);
    var windows = Array.from(new Set(models.map(function (x) { return x.window; })));
    var firstDate = null, lastDate = null;

    for (var i = 0; i < main.length; i++) {
      var d = main[i];
      while (cp < cross.length && cross[cp].date < d.date) { cm.observe(cross[cp].date, observationsFor(cross[cp], k, src)); cp++; }
      if (i >= start) {
        var tIdx = parseInt(targetKey(d, k), 10), day = parseInt(d.date.slice(8, 10), 10), norms = {};
        windows.forEach(function (w) { norms[w] = factorNorms(m, { window: w, day: day, cross: cm.N > 0 ? cm : null }); });
        for (mi = 0; mi < models.length; mi++) {
          var sc = combine(norms[models[mi].window], models[mi].weights).scores;
          var top = topN(sc, TOP_N);
          var hit = top.indexOf(tIdx) >= 0;
          if (hit) res[mi].hits++;
          if (opts.keepSteps) res[mi].steps.push(hit ? 1 : 0);
          res[mi].cum.push(res[mi].hits - (tests + 1) * pHit);
        }
        for (r = 0; r < mc; r++) {
          var a = Math.floor(rng() * size), b, c;
          do { b = Math.floor(rng() * size); } while (b === a);
          do { c = Math.floor(rng() * size); } while (c === a || c === b);
          if (a === tIdx || b === tIdx || c === tIdx) mcHits[r]++;
        }
        if (firstDate === null) firstDate = d.date;
        lastDate = d.date; tests++;
        if (yieldEvery && tests % yieldEvery === 0) {
          if (opts.onProgress) opts.onProgress(i - start + 1, main.length - start);
          await new Promise(function (resolve) { setTimeout(resolve, 0); });
        }
      }
      m.observe(d.date, observationsFor(d, k, src));
    }

    var expected = tests * pHit, sd = Math.sqrt(tests * pHit * (1 - pHit));
    var mcSorted = Array.from(mcHits).sort(function (x, y) { return x - y; });
    var mcMean = mc ? mcHits.reduce(function (s, x) { return s + x; }, 0) / mc : null;
    var step = Math.max(1, Math.ceil(tests / 120));
    res.forEach(function (x) {
      x.tests = tests; x.hitRate = tests ? x.hits / tests : 0; x.expectedHits = expected;
      x.excess = x.hits - expected; x.z = sd > 0 ? (x.hits - expected) / sd : 0;
      x.pValue = binomUpperTail(tests, pHit, x.hits);
      x.series = x.cum.filter(function (_, ix) { return ix % step === 0 || ix === x.cum.length - 1; });
      delete x.cum;
      if (!opts.keepSteps) delete x.steps;
    });
    return {
      k: k, tests: tests, warmup: warm, firstDate: firstDate, lastDate: lastDate, poolDraws: main.length, crossDraws: cross.length,
      baselineRate: pHit, expectedHits: expected,
      randomBaseline: mc ? { runs: mc, meanHits: mcMean, p05: mcSorted[Math.floor(mc * 0.05)], p95: mcSorted[Math.min(mc - 1, Math.floor(mc * 0.95))] } : null,
      models: res, numModels: models.length
    };
  }

  var MODEL_PRESETS = [
    { id: 'default', name: 'Default weights', weights: DEFAULT_WEIGHTS, window: 60 },
    { id: 'recent', name: 'Recent only', weights: { recent: 100, longterm: 0, calendar: 0, repeat: 0, mirror: 0, gap: 0, cross: 0 }, window: 60 },
    { id: 'longterm', name: 'Long-term only', weights: { recent: 0, longterm: 100, calendar: 0, repeat: 0, mirror: 0, gap: 0, cross: 0 }, window: 60 },
    { id: 'calendar', name: 'Calendar-day only', weights: { recent: 0, longterm: 0, calendar: 100, repeat: 0, mirror: 0, gap: 0, cross: 0 }, window: 60 },
    { id: 'gap', name: 'Gap only ("due")', weights: { recent: 0, longterm: 0, calendar: 0, repeat: 0, mirror: 0, gap: 100, cross: 0 }, window: 60 },
    { id: 'equal', name: 'Equal weights', weights: { recent: 1, longterm: 1, calendar: 1, repeat: 1, mirror: 1, gap: 1, cross: 1 }, window: 60 }
  ];

  return {
    FACTORS: FACTORS, FACTOR_LABELS: FACTOR_LABELS, DEFAULT_WEIGHTS: DEFAULT_WEIGHTS, WINDOWS: WINDOWS, REL_WINDOW: REL_WINDOW,
    REPEAT_SPAN: REPEAT_SPAN, GAP_CAP: GAP_CAP, TOP_N: TOP_N, SESSION_ORDER: SESSION_ORDER, FAMILY_DIGITS: FAMILY_DIGITS, MODEL_PRESETS: MODEL_PRESETS,
    normalizeDigits: normalizeDigits, normalizeDate: normalizeDate, normalizeSession: normalizeSession, normalizeFamily: normalizeFamily,
    recordId: recordId, makeRecord: makeRecord, createStore: createStore, parseCSV: parseCSV, importCSV: importCSV,
    sortDraws: sortDraws, observationsFor: observationsFor, toKey: toKey,
    reverseKey: reverseKey, mirrorKey: mirrorKey, mirrorReverseKey: mirrorReverseKey, relatedKeys: relatedKeys,
    createModel: createModel, feedModel: feedModel, factorNorms: factorNorms, combine: combine, topN: topN,
    rank: rank, rankedTable: rankedTable, calendarPatterns: calendarPatterns,
    keyCounts: keyCounts, relationInfo: relationInfo, familyReport: familyReport,
    digitStats: digitStats, patternName: patternName, patternStats: patternStats, straightBoxed: straightBoxed, hotCold: hotCold, pairRelationships: pairRelationships,
    coverage: coverage, binomUpperTail: binomUpperTail, mulberry32: mulberry32, backtest: backtest, targetKey: targetKey
  };
});
