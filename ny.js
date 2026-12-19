// New York open-data loader (data.ny.gov, dataset hsys-3def). Pure: fetch is injected so it can be tested.
// Column names are detected by pattern; if none match, it throws instead of guessing.
const E = require('../engine/pickEngine');

const NY_URL = 'https://data.ny.gov/resource/hsys-3def.json';
const COLS = [['midday','pick3'],['evening','pick3'],['midday','pick4'],['evening','pick4']];

function detectColumns(rows) {
  const keys = new Set(); rows.forEach(r => Object.keys(r).forEach(k => keys.add(k)));
  const kl = Array.from(keys);
  const dateKey = kl.find(k => /^draw_?date$/i.test(k)) || kl.find(k => /date/i.test(k));
  const find = (sess, win) => kl.find(k => { const l = k.toLowerCase(); return l.indexOf(sess) >= 0 && (win ? /win/.test(l) : (/daily|number/.test(l) && !/win/.test(l))); });
  const cols = [find('midday', false), find('evening', false), find('midday', true), find('evening', true)];
  if (!dateKey || !cols.some(Boolean)) throw new Error('unexpected columns from data.ny.gov: ' + (kl.join(', ') || 'none'));
  return { dateKey, cols };
}

function rowsToRecords(rows, fetchedAt) {
  const { dateKey, cols } = detectColumns(rows);
  const records = []; let rejected = 0, repaired = 0;
  rows.forEach(r => cols.forEach((ck, i) => {
    const v = ck ? r[ck] : undefined;
    if (v === undefined || v === null || v === '') return;
    const m = E.makeRecord({ state:'NY', family:COLS[i][1], session:COLS[i][0], date:r[dateKey], digits:String(v), source:'data.ny.gov (hsys-3def)', fetchedAt });
    if (m.record) { records.push(m.record); if (m.repaired) repaired++; } else rejected++;
  }));
  return { records, rejected, repaired };
}

async function fetchNYHistory(fetchFn, now = Date.now()) {
  const url = NY_URL + '?$limit=50000&$order=' + encodeURIComponent('draw_date ASC');
  const res = await fetchFn(url);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const rows = await res.json();
  if (!Array.isArray(rows) || !rows.length) throw new Error('the feed returned no rows');
  const out = rowsToRecords(rows, now);
  if (!out.records.length) throw new Error('no valid results in the feed');
  return out;
}

async function fetchNYDay(fetchFn, dateKey) {
  const url = NY_URL + '?$where=' + encodeURIComponent("date_trunc_ymd(draw_date)='" + dateKey + "'");
  const res = await fetchFn(url);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const rows = await res.json();
  return rows.length ? rowsToRecords(rows, Date.now()).records : [];
}

module.exports = { NY_URL, detectColumns, rowsToRecords, fetchNYHistory, fetchNYDay };
