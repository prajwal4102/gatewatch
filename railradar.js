// Train data client. Uses the RailRadar API when RAILRADAR_API_KEY is set,
// otherwise returns made-up trains in the same shape so the app can be tried.
'use strict';

const fs = require('fs');
const path = require('path');

const BASE = 'https://api.railradar.in';
const CACHE_DIR = process.env.CACHE_DIR || path.join(__dirname, 'cache');
const LIVE_TTL_MS = 2 * 60000;

const key = () => (process.env.RAILRADAR_API_KEY || '').trim();
const isDemo = () => !key();

const quota = { remainingMonth: null, limitMonth: null };
const liveCache = new Map();

async function get(pathname, params = {}) {
  const url = new URL(BASE + pathname);
  for (const [k, v] of Object.entries(params)) if (v != null) url.searchParams.set(k, v);
  const res = await fetch(url, {
    headers: { Authorization: 'Bearer ' + key(), Accept: 'application/json' },
    signal: AbortSignal.timeout(20000),
  });
  const rem = res.headers.get('X-RateLimit-Remaining-Month');
  const lim = res.headers.get('X-RateLimit-Limit-Month');
  if (rem != null) quota.remainingMonth = Number(rem);
  if (lim != null) quota.limitMonth = Number(lim);
  let body = null;
  try {
    body = await res.json();
  } catch {}
  if (!res.ok || !body || body.success === false) {
    const code = body && body.error && body.error.code;
    const msg = body && body.error && body.error.message;
    const err = new Error(`Train data request failed (${res.status}${code ? ' ' + code : ''})${msg ? ': ' + msg : ''}`);
    err.status = res.status;
    err.code = code;
    throw err;
  }
  return body.data;
}

// The day's timetable between two stations. Cached on disk: it costs quota and
// does not change during the day.
async function between(from, to, date) {
  if (isDemo()) return demoBetween(from, to, date);
  const file = path.join(CACHE_DIR, `between-${from}-${to}-${date}.json`);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {}
  const data = await get(`/v1/trains/between/${encodeURIComponent(from)}/${encodeURIComponent(to)}`, { date, live: 'true' });
  const trains = (data && data.trains) || [];
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(trains));
  return trains;
}

async function live(number, startDate) {
  if (isDemo()) return demoLive(number, startDate);
  const k = number + '|' + startDate;
  const hit = liveCache.get(k);
  if (hit && Date.now() - hit.at < LIVE_TTL_MS) return hit.data;
  let data = null;
  try {
    data = await get(`/v1/trains/${encodeURIComponent(number)}/live`, { date: startDate });
  } catch (e) {
    if (e.status === 429 || e.status === 401 || e.status === 403) throw e;
    data = null; // not running / not tracked: fall back to the timetable
  }
  liveCache.set(k, { at: Date.now(), data });
  return data;
}

// ---------- demo data ----------

function seeded(seed) {
  let h = 2166136261;
  for (const ch of String(seed)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return () => {
    h ^= h << 13;
    h ^= h >>> 17;
    h ^= h << 5;
    return ((h >>> 0) % 100000) / 100000;
  };
}

const hhmm = (m) => {
  m = ((Math.round(m) % 1440) + 1440) % 1440;
  return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
};

function demoBetween(from, to, date) {
  const rnd = seeded(from + to + date);
  const trains = [];
  // Anchor a few trains near the current time so the demo always shows activity.
  const now = new Date(Date.now() + 330 * 60000);
  const nowMin = now.getUTCHours() * 60 + now.getUTCMinutes();
  const anchor = from < to ? [nowMin + 4, nowMin + 38] : [nowMin + 17, nowMin + 71];
  const times = [...anchor];
  for (let m = 300 + rnd() * 40; m < 1400; m += 35 + rnd() * 55) times.push(m);
  times.sort((a, b) => a - b);
  times.forEach((dep, i) => {
    if (dep >= 1440) return;
    const run = 6 + Math.round(rnd() * 5);
    const kind = rnd() < 0.35 ? 'express' : 'passenger';
    trains.push({
      train: {
        number: String((from < to ? 16500 : 17300) + i * 3),
        name: `Demo ${kind === 'express' ? 'Express' : 'Passenger'} ${i + 1}`,
        type: kind,
      },
      from: { code: from, departure: hhmm(dep), day: 1 },
      to: { code: to, arrival: hhmm(dep + run), day: 1 },
    });
  });
  return trains;
}

function demoLive(number) {
  const rnd = seeded(number);
  const r = rnd();
  if (r < 0.3) return null; // untracked train
  return {
    trainNumber: number,
    isLive: true,
    lastUpdatedAt: new Date(Date.now() - Math.round(rnd() * 6) * 60000).toISOString(),
    delayMinutes: Math.round(rnd() * 9),
    currentLocation: {},
    route: [],
  };
}

module.exports = { between, live, isDemo, quota };
