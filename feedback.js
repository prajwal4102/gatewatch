'use strict';
// "Is this right?" reports from people standing at the gate. Each report is one line in
// feedback.jsonl, kept together with what the app was saying at that moment, so the
// app's accuracy can be measured. Nothing about the person is stored.
const fs = require('fs');
const path = require('path');

const CACHE_DIR = process.env.CACHE_DIR || path.join(__dirname, 'cache');
const FILE = path.join(CACHE_DIR, 'feedback.jsonl');
const MAX_BYTES = 2 * 1024 * 1024;
const MIN = 60000;
const STATES = ['open', 'soon', 'closed', 'none'];
const recentTimes = [];   // a simple brake on floods: 120 reports an hour in total

const text = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').slice(0, n) : '');
const gateKey = (cfg) => [Number(cfg.gate.lat).toFixed(5), Number(cfg.gate.lng).toFixed(5), text(cfg.s1.code, 8), text(cfg.s2.code, 8)].join('|');

function readAll() {
  try {
    return fs.readFileSync(FILE, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}
function summary(key) {
  const mine = readAll().filter((r) => r.key === key);
  return { total: mine.length, right: mine.filter((r) => r.right).length };
}

// status(cfg) is the server's own answer for the gate; its view is stored beside the report.
async function add(body, status) {
  const cfg = body && body.cfg;
  if (!cfg || !cfg.gate || !cfg.s1 || !cfg.s2 || !Number.isFinite(Number(cfg.gate.lat)) || !Number.isFinite(Number(cfg.gate.lng))) throw Object.assign(new Error('That report is missing its gate.'), { status: 400 });
  if (typeof body.right !== 'boolean') throw Object.assign(new Error('Say whether the app was right.'), { status: 400 });
  const shown = STATES.includes(body.shown) ? body.shown : null;
  if (!shown) throw Object.assign(new Error('That report is missing what the app showed.'), { status: 400 });
  const actual = body.actual === 'open' || body.actual === 'closed' ? body.actual : null;
  const now = Date.now();
  while (recentTimes.length && now - recentTimes[0] > 60 * MIN) recentTimes.shift();
  if (recentTimes.length >= 120) throw Object.assign(new Error('Too many reports right now. Try again later.'), { status: 429 });
  recentTimes.push(now);
  try { if (fs.statSync(FILE).size > MAX_BYTES) throw Object.assign(new Error('The report log is full.'), { status: 503 }); } catch (e) { if (e.status) throw e; }

  const key = gateKey(cfg);
  let seen = null;
  try {
    const r = await status(cfg);
    seen = {
      blind: !!r.blind,
      trains: (r.upcoming || []).slice(0, 3).map((p) => ({
        number: p.number, inMin: +((p.etaMs - r.now) / MIN).toFixed(1),
        stage: p.confirmed ? 'left' : p.held ? 'standing' : 'forecast', waitKm: p.waitKm, note: p.note || '',
      })),
      passed: (r.recent || []).map((x) => ({ number: x.number, agoMin: +((r.now - x.atMs) / MIN).toFixed(1) })),
    };
  } catch {}
  const rec = { at: now, key, label: text(cfg.gate.label, 80), shown, big: text(body.big, 60), right: body.right, actual, seen };
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.appendFileSync(FILE, JSON.stringify(rec) + '\n');
  return { ok: true, ...summary(key) };
}

module.exports = { add, summary, gateKey, readAll };
