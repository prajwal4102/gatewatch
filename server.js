// Gate Watch: local server. Run with:  node --env-file-if-exists=.env server.js
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { findCrossings, distM } = require('./osm');
const rr = require('./railradar');
const { getPasses } = require('./ntespasses');
const push = require('./push');
const feedback = require('./feedback');
const { MIN, istDate, addDays, passesFromBetween, applyLive, evaluate } = require('./engine');

const PORT = Number(process.env.PORT) || 5178;
const HOST = process.env.HOST || '127.0.0.1';
const MAX_LIVE_CALLS = 6;
// Where train data comes from: "ntes" (official site, no key), "railradar" (needs a key) or "demo".
const SOURCE = (process.env.DATA_SOURCE || 'ntes').toLowerCase();

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

// The caller's address, for rate limits only. Behind the web server the real address is the
// last entry it added to X-Forwarded-For; anything earlier in that header can be faked.
function clientIp(req) {
  const direct = (req.socket && req.socket.remoteAddress) || '';
  const local = /^(::1|127\.|::ffff:127\.)/.test(direct);
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
  return local && fwd.length ? fwd[fwd.length - 1] : direct;
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (c) => {
      s += c;
      if (s.length > 1e5) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(s || '{}'));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
  });
}

const validPoint = (p) => p && isFinite(p.lat) && isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;
const validCode = (c) => typeof c === 'string' && /^[A-Za-z0-9]{1,10}$/.test(c);

async function status(cfg) {
  const { gate, s1, s2 } = cfg;
  if (!validPoint(gate) || !validPoint(s1) || !validPoint(s2) || !validCode(s1.code) || !validCode(s2.code)) {
    const e = new Error('Setup is incomplete: need the gate and a station code on each side.');
    e.status = 400;
    throw e;
  }
  const now = Date.now();
  const warnings = [];
  let passes = [];
  let window = null;
  let recent = [];
  let fast = false;
  let blind = false;
  if (SOURCE === 'ntes') {
    const clean = (list) => (Array.isArray(list) ? list.filter((s) => validPoint(s) && validCode(s.code)).slice(0, 12) : []);
    const r = await getPasses({ gate, s1, s2, sideA: clean(cfg.sideA), sideB: clean(cfg.sideB), lead: Number(cfg.lead) || 3 }, now);
    passes = r.passes;
    warnings.push(...r.warnings);
    window = r.window;
    recent = r.recent;
    fast = r.fast;
    blind = r.blind;
  } else {
    const d1 = distM(s1, gate);
    const d2 = distM(gate, s2);
    const frac = d1 / (d1 + d2);

    const today = istDate(now);
    const istHour = new Date(now + 330 * MIN).getUTCHours();
    const dates = [today];
    if (istHour < 2) dates.unshift(addDays(today, -1));
    if (istHour >= 22) dates.push(addDays(today, 1));

    for (const date of dates) {
      const [fwd, back] = await Promise.all([rr.between(s1.code, s2.code, date), rr.between(s2.code, s1.code, date)]);
      passes.push(...passesFromBetween(fwd, frac, date, 'towards ' + (s2.name || s2.code)));
      passes.push(...passesFromBetween(back, 1 - frac, date, 'towards ' + (s1.name || s1.code)));
    }
    const seen = new Set();
    passes = passes.filter((p) => {
      const k = p.number + '|' + Math.round(p.schedMs / MIN);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });

    // Ask for live status only for trains that could matter right now.
    const candidates = passes
      .filter((p) => p.schedMs > now - 120 * MIN && p.schedMs < now + 45 * MIN)
      .sort((a, b) => Math.abs(a.schedMs - now) - Math.abs(b.schedMs - now))
      .slice(0, MAX_LIVE_CALLS);
    for (const p of candidates) {
      try {
        applyLive(p, await rr.live(p.number, p.startDate), now);
      } catch (e) {
        warnings.push(e.status === 429 ? 'Monthly request limit reached; showing timetable times only.' : e.message);
        break;
      }
    }
  }

  passes.sort((a, b) => a.etaMs - b.etaMs);
  const opts = { lead: Number(cfg.lead) || 3, clear: Number(cfg.clear) || 2 };
  const verdict = evaluate(passes, now, opts);
  const upcoming = passes.filter((p) => !p.passed && p.etaMs + opts.clear * MIN >= now).slice(0, 8);

  return {
    mode: SOURCE === 'ntes' ? 'ntes' : rr.isDemo() ? 'demo' : 'live',
    window,
    now,
    verdict,
    upcoming,
    recent,   // trains confirmed past the gate in the last few minutes
    fast,     // a train is close: worth checking again sooner
    blind,    // no live board could be read for this gate: the answer is unknown, not "open"
    timeline: passes.map((p) => ({ etaMs: p.etaMs, source: p.source, passed: p.passed || p.etaMs < now })),
    listedTrains: passes.length,
    opts,
    quota: rr.quota,
    warnings,
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return send(res, 200, fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8'), 'text/html');
    }
    // pages and files the Play Store app needs: the privacy policy, and proof that the site and the app belong together
    if (req.method === 'GET' && url.pathname === '/privacy') {
      return send(res, 200, fs.readFileSync(path.join(__dirname, 'public', 'privacy.html'), 'utf8'), 'text/html');
    }
    if (req.method === 'GET' && url.pathname === '/.well-known/assetlinks.json') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
      return res.end(fs.readFileSync(path.join(__dirname, 'public', 'assetlinks.json')));
    }
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true, source: SOURCE });
    // files the installed app (PWA) needs
    const STATIC = { '/manifest.webmanifest': 'application/manifest+json', '/sw.js': 'text/javascript', '/icons/icon-192.png': 'image/png', '/icons/icon-512.png': 'image/png', '/icons/badge-96.png': 'image/png' };
    if (req.method === 'GET' && STATIC[url.pathname]) {
      res.writeHead(200, { 'Content-Type': STATIC[url.pathname], 'Cache-Control': 'no-cache' });
      return res.end(fs.readFileSync(path.join(__dirname, 'public', url.pathname)));
    }
    if (req.method === 'GET' && url.pathname === '/api/setup') {
      const lat = Number(url.searchParams.get('lat'));
      const lng = Number(url.searchParams.get('lng'));
      if (!validPoint({ lat, lng }) || !url.searchParams.get('lat')) return send(res, 400, { error: 'Need a valid lat and lng.' });
      return send(res, 200, await findCrossings(lat, lng));
    }
    if (req.method === 'GET' && url.pathname === '/api/geocode') {
      const q = (url.searchParams.get('q') || '').trim().slice(0, 120);
      if (q.length < 3) return send(res, 400, { error: 'Type at least 3 letters.' });
      const u = new URL('https://nominatim.openstreetmap.org/search');
      u.search = new URLSearchParams({ format: 'jsonv2', q, countrycodes: 'in', limit: '6' }).toString();
      const r = await fetch(u, { headers: { 'User-Agent': 'gate-watch/0.1', 'Accept-Language': 'en' }, signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error('Place search failed (' + r.status + ')');
      const list = await r.json();
      return send(res, 200, { places: list.map((p) => ({ name: p.display_name, lat: +p.lat, lng: +p.lon })) });
    }
    // background alerts
    if (req.method === 'GET' && url.pathname === '/api/push/key') return send(res, 200, { key: push.publicKey() });
    if (req.method === 'POST' && url.pathname === '/api/push/subscribe') return send(res, 200, push.subscribe(await readJson(req), req.headers.origin || ''));
    if (req.method === 'POST' && url.pathname === '/api/push/unsubscribe') return send(res, 200, push.unsubscribe(await readJson(req)));
    if (req.method === 'POST' && url.pathname === '/api/note') return send(res, 200, feedback.note(await readJson(req), clientIp(req)));
    if (req.method === 'POST' && url.pathname === '/api/feedback/summary') return send(res, 200, feedback.summaryFor(await readJson(req)));
    if (req.method === 'POST' && url.pathname === '/api/feedback') return send(res, 200, await feedback.add(await readJson(req), status, clientIp(req)));
    if (req.method === 'POST' && url.pathname === '/api/push/test') return send(res, 200, await push.test(await readJson(req)));
    if (req.method === 'POST' && url.pathname === '/api/status') {
      return send(res, 200, await status(await readJson(req)));
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    send(res, e.status && e.status < 500 ? e.status : 502, { error: e.message });
  }
});

push.start(status);

server.listen(PORT, HOST, () => {
  console.log(`Gate Watch on http://${HOST}:${PORT}  (${SOURCE === 'ntes' ? 'NTES live boards' : rr.isDemo() ? 'DEMO data: no API key set' : 'RailRadar live data'})`);
});
