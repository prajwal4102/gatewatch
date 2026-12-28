// Reads live station boards from the public NTES site (enquiry.indianrail.gov.in),
// the official Indian Railways running-status service. No key needed.
// It is an HTML site, not an API: if the page layout changes, parsing here breaks.
'use strict';

const BASE = 'https://enquiry.indianrail.gov.in/mntes';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const BOARD_TTL_MS = 90 * 1000; // be gentle: never refetch a board more often than this

const jar = new Map();
let sessionAt = 0;
let chain = Promise.resolve(); // one request at a time
const boardCache = new Map();

function storeCookies(res) {
  for (const c of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
}
const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

async function req(pathname, opts = {}) {
  const res = await fetch(BASE + pathname, {
    method: opts.body ? 'POST' : 'GET',
    headers: {
      'User-Agent': UA,
      Referer: BASE + '/',
      Cookie: cookieHeader(),
      ...(opts.body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
    },
    body: opts.body,
    signal: AbortSignal.timeout(30000),
  });
  storeCookies(res);
  if (!res.ok) throw new Error(`NTES responded ${res.status}`);
  return res.text();
}

async function ensureSession() {
  if (jar.size && Date.now() - sessionAt < 10 * 60000) return;
  jar.clear();
  await req('/');
  sessionAt = Date.now();
}

// The site's own forms fetch a one-time token before every submit; do the same.
async function post(query, fields) {
  const raw = await req('/GetCSRFToken?t=' + Date.now());
  let tok;
  try {
    tok = JSON.parse(raw);
  } catch {
    throw new Error('NTES did not return a form token');
  }
  const body = new URLSearchParams({ lan: 'en', appLang: 'en', ...fields, [tok[0]]: tok[1] });
  return req(query, { body: body.toString() });
}

const strip = (s) => s.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const clock = (s) => {
  const m = /(\d{1,2}):(\d{2})/.exec(s || '');
  return m ? +m[1] * 60 + +m[2] : null;
};

function parseCell(html) {
  // Expected time (marked *), a delay badge, then the scheduled time in small print.
  const exp = /<font color[^>]*>([\s\S]*?)<\/font>/i.exec(html);
  const badge = /<span[^>]*>([\s\S]*?)<\/span>/i.exec(html);
  const sched = /<font size="1"[^>]*>([\s\S]*?)<\/font>/i.exec(html);
  const text = strip(html);
  return {
    expectedMin: clock(exp ? exp[1] : ''),
    scheduledMin: clock(sched ? sched[1] : ''),
    delayText: badge ? strip(badge[1]) : '',
    terminal: /\b(Source|Destination)\b/i.test(text),
  };
}

function parseBoard(html) {
  const trains = [];
  const rows = html.split(/<tr[\s>]/i);
  for (const row of rows) {
    const num = /<b>\s*(\d{5})\s*<\/b>/.exec(row);
    if (!num || !/onTrainStatus\(/.test(row)) continue;
    const cells = row.split(/<td[\s>]/i).slice(1);
    if (cells.length < 4) continue;
    const names = [...cells[1].matchAll(/<b>([\s\S]*?)<\/b>/g)].map((m) => strip(m[1]));
    const od = /\(([A-Z0-9]+)-([A-Z0-9]+)\)/.exec(cells[1]);
    const start = /onTrainStatus\('\d+',[^,]+,'([^']+)'\)/.exec(row);
    trains.push({
      number: num[1],
      name: names[1] || '',
      origin: od ? od[1] : null,
      destination: od ? od[2] : null,
      startDate: start ? start[1] : null,
      arrival: parseCell(cells[2]),
      departure: parseCell(cells[3]),
    });
  }
  return trains;
}

/**
 * Trains arriving at or departing from a station in the next 2, 4 or 8 hours.
 * @param code   station code, e.g. "YPR"
 * @param toCode optional: only trains going on to this station
 */
function board(code, toCode = '', hours = 4) {
  const key = `${code}|${toCode}|${hours}`;
  const hit = boardCache.get(key);
  if (hit && Date.now() - hit.at < BOARD_TTL_MS) return Promise.resolve(hit.value);
  const run = chain.then(async () => {
    const again = boardCache.get(key);
    if (again && Date.now() - again.at < BOARD_TTL_MS) return again.value;
    await ensureSession();
    const fields = { jFromStationInput: code, jToStationInput: toCode, nHr: String(hours), jStnName: '', jStation: '' };
    let html;
    try {
      html = await post('/q?opt=LiveStation&subOpt=show', fields);
    } catch (e) {
      jar.clear(); // session may have expired: retry once from scratch
      await ensureSession();
      html = await post('/q?opt=LiveStation&subOpt=show', fields);
    }
    if (/captcha/i.test(strip(html).slice(0, 4000)) && !/Trains? departing/i.test(html)) {
      throw new Error('NTES asked for a human check; not continuing.');
    }
    const value = { fetchedAt: Date.now(), trains: parseBoard(html), recognised: /departing from\/arriving at/i.test(html) };
    boardCache.set(key, { at: Date.now(), value });
    return value;
  });
  chain = run.catch(() => {});
  return run;
}

// ---------- train schedules (stop lists) ----------

const fs = require('fs');
const path = require('path');
const CACHE_DIR = process.env.CACHE_DIR || path.join(__dirname, 'cache');
const SCHED_TTL_MS = 14 * 24 * 3600 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseSchedule(html) {
  // Row cells: serial | name <br> code | day | arrival <br> departure | halt | km
  const stops = [];
  for (const row of html.split(/<tr[\s>]/i)) {
    const cells = row.split(/<td[\s>]/i).slice(1).map((c) => ('<' + c).split(/<br\s*\/?>/i).map(strip));
    if (cells.length < 5 || cells[1].length < 2 || cells[3].length < 2) continue;
    const code = cells[1][1];
    if (!/^\d+$/.test(cells[0][0]) || !/^[A-Z0-9]{1,6}$/.test(code) || !/^\d+$/.test(cells[2][0])) continue;
    const day = +cells[2][0];
    const arr = clock(cells[3][0]);
    const dep = clock(cells[3][1]);
    const km = Number(cells[cells.length - 1][0]);
    stops.push({
      code,
      name: cells[1][0],
      // minutes since midnight of the journey's first day
      arr: arr == null ? null : (day - 1) * 1440 + arr,
      dep: dep == null ? null : (day - 1) * 1440 + dep,
      km: isFinite(km) ? km : null,
    });
  }
  return stops;
}

function cachedSchedule(number) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, `sched-${number}.json`), 'utf8'));
    if (Date.now() - j.at < SCHED_TTL_MS) return j.stops;
  } catch {}
  return null;
}

// A train's list of stops. Saved to disk, since it rarely changes.
function schedule(number) {
  if (!/^\d{5}$/.test(number)) return Promise.resolve([]);
  const hit = cachedSchedule(number);
  if (hit) return Promise.resolve(hit);
  const run = chain.then(async () => {
    const again = cachedSchedule(number);
    if (again) return again;
    await ensureSession();
    await sleep(300);
    const html = await post('/q?opt=TrainServiceSchedule&subOpt=show&trainNo=' + number, { trainNo: number });
    const stops = parseSchedule(html);
    if (!stops.length) throw new Error('Could not read the stop list of train ' + number);
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(path.join(CACHE_DIR, `sched-${number}.json`), JSON.stringify({ at: Date.now(), stops }));
    return stops;
  });
  chain = run.catch(() => {});
  return run;
}

// ---------- where one train actually is ----------
// The site's "spot your train" page says which station the train last arrived at or
// left (including stations it does not stop at) and when. Used to confirm that a train
// really is on its way to the gate, instead of trusting the station board's forecast.

const RUN_TTL_MS = 60 * 1000;
const runCache = new Map();
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

function parseRunning(html, startDate, now = Date.now()) {
  const id = 'id="train' + String(startDate).toLowerCase() + '"';
  const i = html.indexOf(id);
  if (i < 0) return null;
  const j = html.indexOf('id="train', i + id.length);
  const block = html.slice(i, j < 0 ? i + 200000 : j);
  const m = /<h6[^>]*>\s*<b>([\s\S]*?)<\/b>/i.exec(block);
  if (!m) return null;
  const text = strip(m[1]);
  const out = { text, kind: 'other', code: null, station: null, atMs: null };
  if (/cancel/i.test(text)) out.kind = 'cancelled';
  else if (/yet to start/i.test(text)) out.kind = 'notstarted';
  else if (/^depart/i.test(text)) out.kind = 'departed';
  else if (/^arriv|^reach/i.test(text)) out.kind = 'arrived';
  const st = /(?:from|at)\s+([A-Z0-9 .'-]+?)\s*\(([A-Z0-9]{1,6})\)/.exec(text);
  if (st) { out.station = st[1].trim(); out.code = st[2]; }
  const t = /(\d{1,2}):(\d{2})\s+(\d{1,2})-([A-Za-z]{3})/.exec(text);
  if (t && MONTHS[t[4].toLowerCase()] != null) {
    const IST = 330 * 60000;
    const year = new Date(now + IST).getUTCFullYear();
    let best = null;
    for (const y of [year - 1, year, year + 1]) {     // the page gives no year: take the one nearest to now
      const ms = Date.UTC(y, MONTHS[t[4].toLowerCase()], +t[3], +t[1], +t[2]) - IST;
      if (best == null || Math.abs(ms - now) < Math.abs(best - now)) best = ms;
    }
    out.atMs = best;
  }
  return out;
}

function running(number, startDate, ttl = RUN_TTL_MS) {
  if (!/^\d{5}$/.test(number) || !/^\d{1,2}-[A-Za-z]{3}-\d{4}$/.test(startDate || '')) return Promise.resolve(null);
  const key = number + '|' + startDate;
  const hit = runCache.get(key);
  if (hit && Date.now() - hit.at < ttl) return Promise.resolve(hit.value);
  const run = chain.then(async () => {
    const again = runCache.get(key);
    if (again && Date.now() - again.at < ttl) return again.value;
    await ensureSession();
    const html = await post('/tr?opt=TrainRunning&subOpt=FindRunningInstancePop&trainNo=' + number + '&refDate=' + startDate, { trainNo: number });
    if (/captcha/i.test(strip(html).slice(0, 4000)) && !/Start Date/i.test(html)) throw new Error('NTES asked for a human check; not continuing.');
    const value = parseRunning(html, startDate);
    runCache.set(key, { at: Date.now(), value });
    if (runCache.size > 200) for (const [k, v] of runCache) if (Date.now() - v.at > 10 * RUN_TTL_MS) runCache.delete(k);
    return value;
  });
  chain = run.catch(() => {});
  return run;
}

module.exports = { board, schedule, cachedSchedule, parseBoard, parseSchedule, running, parseRunning };
