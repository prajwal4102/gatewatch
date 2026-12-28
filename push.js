// Gate Watch: background alerts (Web Push).
// The server watches each subscribed gate and messages the phone when the gate's
// state changes, so alerts arrive with the app closed. No outside packages:
// message encryption (RFC 8291) and sender identity (VAPID, RFC 8292) use Node's crypto.
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const CACHE_DIR = process.env.CACHE_DIR || path.join(__dirname, 'cache');
const KEY_FILE = path.join(CACHE_DIR, 'push-keys.json');
const SUB_FILE = path.join(CACHE_DIR, 'push-subs.json');
const MIN = 60000;
const MAX_SUBS = 500;
const MAX_GATES = 25;                    // distinct gates watched at once (keeps load on the train site low)
const STALE_MS = 45 * 24 * 60 * MIN;     // forget phones that have not opened the app in 45 days
// Only real browser push services may be contacted (stops this being used to call arbitrary hosts).
const PUSH_HOSTS = ['googleapis.com', 'google.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'];

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const fromB64u = (s) => Buffer.from(String(s), 'base64url');

// ---------- sender identity ----------
let keys = null;
function loadKeys() {
  if (keys) return keys;
  let jwk = null;
  try { jwk = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8')); } catch {}
  if (!jwk || !jwk.d) {
    const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    jwk = pair.privateKey.export({ format: 'jwk' });
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(KEY_FILE, JSON.stringify(jwk), { mode: 0o600 });
  }
  keys = {
    privateKey: crypto.createPrivateKey({ key: jwk, format: 'jwk' }),
    publicRaw: Buffer.concat([Buffer.from([4]), fromB64u(jwk.x), fromB64u(jwk.y)]),
  };
  return keys;
}
const publicKey = () => b64u(loadKeys().publicRaw);

function vapidHeader(endpoint, subject) {
  const k = loadKeys();
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject }));
  const sig = crypto.sign('sha256', Buffer.from(head + '.' + claims), { key: k.privateKey, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${b64u(k.publicRaw)}`;
}

// ---------- message encryption (aes128gcm) ----------
function encrypt(payload, p256dh, auth) {
  const uaPublic = fromB64u(p256dh);
  const authSecret = fromB64u(auth);
  const ecdh = crypto.createECDH('prime256v1');
  const asPublic = ecdh.generateKeys();
  const shared = ecdh.computeSecret(uaPublic);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, authSecret, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32));
  const salt = crypto.randomBytes(16);
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

const allowedEndpoint = (endpoint) => {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && PUSH_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith('.' + h));
  } catch { return false; }
};

// Returns 'ok', 'gone' (the phone unsubscribed) or 'failed'.
async function sendPush(sub, message, ttl = 300) {
  if (!allowedEndpoint(sub.endpoint)) return 'gone';
  try {
    const r = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        Authorization: vapidHeader(sub.endpoint, sub.origin),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(ttl),
        Urgency: 'high',
      },
      body: encrypt(JSON.stringify(message), sub.p256dh, sub.auth),
      signal: AbortSignal.timeout(15000),
    });
    if (r.status === 404 || r.status === 410) return 'gone';
    return r.ok ? 'ok' : 'failed';
  } catch { return 'failed'; }
}

// ---------- who wants alerts ----------
let subs = null;
function loadSubs() {
  if (subs) return subs;
  try { subs = JSON.parse(fs.readFileSync(SUB_FILE, 'utf8')); } catch { subs = []; }
  if (!Array.isArray(subs)) subs = [];
  return subs;
}
function saveSubs() {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(SUB_FILE, JSON.stringify(subs), { mode: 0o600 });
  } catch {}
}

const num = (v, lo, hi, dflt) => (isFinite(v) && v >= lo && v <= hi ? Number(v) : dflt);
const text = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').slice(0, n);
const validPoint = (p) => p && isFinite(p.lat) && isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;
const validCode = (c) => typeof c === 'string' && /^[A-Za-z0-9]{1,10}$/.test(c);
const station = (s) => ({ lat: +s.lat, lng: +s.lng, code: s.code, name: text(s.name, 60) });
const stations = (list) => (Array.isArray(list) ? list.filter((s) => validPoint(s) && validCode(s.code)).slice(0, 12).map(station) : []);

function cleanCfg(c) {
  if (!c || !validPoint(c.gate) || !validPoint(c.s1) || !validPoint(c.s2) || !validCode(c.s1.code) || !validCode(c.s2.code)) return null;
  return {
    gate: { lat: +c.gate.lat, lng: +c.gate.lng, label: text(c.gate.label, 80) },
    s1: station(c.s1), s2: station(c.s2),
    sideA: stations(c.sideA), sideB: stations(c.sideB),
    lead: num(c.lead, 1, 30, 3), clear: num(c.clear, 0, 15, 2),
  };
}
const gateKey = (c) => [c.gate.lat.toFixed(5), c.gate.lng.toFixed(5), c.s1.code, c.s2.code, c.lead, c.clear].join('|');

function subscribe(body, origin) {
  const s = body && body.sub;
  // one phone can follow several gates (its favourites)
  const cfgs = (Array.isArray(body && body.cfgs) ? body.cfgs : [body && body.cfg]).slice(0, 6).map(cleanCfg).filter(Boolean);
  const cfg = cfgs[0];
  const bad = (m) => Object.assign(new Error(m), { status: 400 });
  if (!s || typeof s.endpoint !== 'string' || s.endpoint.length > 1000 || !allowedEndpoint(s.endpoint)) throw bad('This browser\'s alert service is not supported.');
  if (!s.keys || fromB64u(s.keys.p256dh).length !== 65 || fromB64u(s.keys.auth).length !== 16) throw bad('The alert subscription is incomplete.');
  if (!cfg) throw bad('Choose a gate before turning alerts on.');
  let okOrigin = null;
  try { const u = new URL(origin); if (u.protocol === 'https:' || u.hostname === 'localhost') okOrigin = u.origin; } catch {}
  if (!okOrigin) throw bad('Alerts need the secure (https) site.');
  const p = (body && body.prefs) || {};
  const list = loadSubs();
  const mine = list.filter((x) => x.endpoint === s.endpoint);
  const others = list.filter((x) => x.endpoint !== s.endpoint);
  const wanted = [...new Map(cfgs.map((c) => [gateKey(c), c])).entries()];
  if (others.length + wanted.length > MAX_SUBS) throw Object.assign(new Error('Alerts are full right now. Try again later.'), { status: 503 });
  if (new Set([...others.map((x) => x.key), ...wanted.map(([k]) => k)]).size > MAX_GATES) throw Object.assign(new Error('Too many gates are being watched right now. Try again later.'), { status: 503 });
  const recs = wanted.map(([key, c]) => {
    const old = mine.find((x) => x.key === key) || {};      // a gate already followed keeps its state
    return {
      endpoint: s.endpoint, p256dh: s.keys.p256dh, auth: s.keys.auth, origin: okOrigin, cfg: c, key,
      prefs: { soon: p.soon !== false, closed: p.closed !== false, open: p.open !== false, quiet: p.quiet === true },
      last: old.last || null, sentAt: old.sentAt || 0, sentKind: old.sentKind || null, seen: Date.now(),
    };
  });
  subs = [...others, ...recs];
  saveSubs();
  return { ok: true, gates: recs.length };
}

function unsubscribe(body) {
  const list = loadSubs();
  const keep = list.filter((x) => x.endpoint !== (body && body.endpoint));
  if (keep.length !== list.length) { subs = keep; saveSubs(); }
  return { ok: true };
}

const lastTest = new Map();
async function test(body) {
  const rec = loadSubs().find((x) => x.endpoint === (body && body.endpoint));
  if (!rec) throw Object.assign(new Error('Alerts are not on for this phone yet.'), { status: 404 });
  if (Date.now() - (lastTest.get(rec.endpoint) || 0) < 15000) throw Object.assign(new Error('Wait a few seconds before another test.'), { status: 429 });
  lastTest.set(rec.endpoint, Date.now());
  const r = await sendPush(rec, { title: 'Gate Watch test alert', body: `Alerts are working for ${rec.cfg.gate.label || 'your gate'}.`, tag: 'gatewatch-test' }, 60);
  if (r === 'gone') { unsubscribe(rec); throw Object.assign(new Error('This phone\'s alert subscription has expired. Turn alerts off and on again.'), { status: 410 }); }
  if (r !== 'ok') throw Object.assign(new Error('The alert service did not accept the message. Try again.'), { status: 502 });
  return { ok: true };
}

// ---------- deciding the gate's state (same rule as the app) ----------
function judge(passes, now, opts) {
  const wins = [];
  for (const p of passes) {
    const a = p.etaMs - opts.lead * MIN, b = p.etaMs + opts.clear * MIN;
    if (b < now) continue;
    const w = wins[wins.length - 1];
    if (w && a <= w.to) { w.to = Math.max(w.to, b); w.trains.push(p); } else wins.push({ from: a, to: b, trains: [p] });
  }
  const w = wins[0];
  if (!w) return { state: 'open', win: null };
  if (now >= w.from) return { state: 'closed', win: w };
  // A train that has not left its station (standing further away, or not started) gives no
  // countdown: the gate is open for now, and the countdown begins when it leaves.
  if (w.from - now <= 10 * MIN && w.trains[0].held && w.trains[0].waitKm == null) return { state: 'open', win: w, pending: true };
  if (w.from - now <= 10 * MIN) return { state: 'soon', win: w };
  return { state: 'open', win: w };
}
const clock = (ms) => new Date(ms + 330 * MIN).toISOString().slice(11, 16);          // India time
const dur = (m) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`);
function wording(v, now, label, kind) {
  const at = label ? `${label}: ` : '';
  const t = v.win && v.win.trains[0];
  const name = t ? `${t.number} ${t.name || ''}`.trim() : '';
  if (v.state === 'soon' && kind === 'open') return { title: `${at}gate likely open, briefly`, body: `Closes again in about ${dur(Math.max(1, Math.round((v.win.from - now) / MIN)))}. Train at ${clock(t.etaMs)} · ${name}` };
  if (v.state === 'soon' && t.waitKm != null) return { title: `${at}gate can close any moment`, body: `${name} is standing ${t.waitKm} km away and has not left yet.` };
  if (v.state === 'soon') return { title: `${at}gate closing soon`, body: `Closes in about ${dur(Math.max(1, Math.round((v.win.from - now) / MIN)))}. Train at ${clock(t.etaMs)} · ${name}` };
  if (v.state === 'closed' && (t.held || t.stuck)) return { title: `${at}gate likely closed`, body: `${name} is waiting nearby.` };
  if (v.state === 'closed') return { title: `${at}gate likely closed`, body: `Should open about ${clock(v.win.to)}. ${v.win.trains.length > 1 ? v.win.trains.length + ' trains back to back' : name}` };
  if (v.pending) return { title: `${at}gate likely open again`, body: `Open for now. ${name} has not left its station yet.` };
  return { title: `${at}gate likely open again`, body: v.win ? `Clear for about ${dur(Math.max(1, Math.round((v.win.from - now) / MIN)))}. Next train at ${clock(t.etaMs)} · ${name}` : 'No trains due for now.' };
}
// Which change deserves an alert. A wobble from "closed" back to "closing soon" (a train's
// expected time shifting by a minute) is not news; neither is the first look at a gate.
// Returns { kind, keep }: the alert to send (or null) and the state to remember.
// gapMin = minutes until the next closure when the state is "soon".
function alertFor(prev, cur, gapMin) {
  if (!prev || prev === cur) return { kind: null, keep: cur };
  if (cur === 'soon') {
    if (prev === 'open') return { kind: 'soon', keep: 'soon' };
    // was closed: a real gap of 4+ minutes is worth an "open for a bit" alert; less is a wobble, still closed
    return gapMin >= 4 ? { kind: 'open', keep: 'soon' } : { kind: null, keep: 'closed' };
  }
  if (cur === 'closed') return { kind: 'closed', keep: 'closed' };
  return { kind: prev === 'closed' ? 'open' : null, keep: 'open' };
}
const isNight = (now) => { const h = new Date(now + 330 * MIN).getUTCHours(); return h >= 22 || h < 6; };

// ---------- the watcher ----------
let busy = false;
async function tick(status) {
  if (busy) return;
  busy = true;
  try {
    const list = loadSubs();
    const now = Date.now();
    const fresh = list.filter((x) => now - (x.seen || 0) < STALE_MS);
    let dirty = fresh.length !== list.length;
    if (dirty) { subs = fresh; }
    const groups = new Map();
    for (const s of subs) { if (!groups.has(s.key)) groups.set(s.key, []); groups.get(s.key).push(s); }
    for (const members of groups.values()) {
      let r;
      try { r = await status(members[0].cfg); } catch { continue; }            // train site unreachable: say nothing rather than guess
      if (r.blind) continue;                                                   // no data for this gate: say nothing
      const v = judge(r.upcoming || [], r.now, r.opts);
      for (const s of members) {
        const gapMin = v.win ? (v.win.from - r.now) / MIN : 0;
        const { kind, keep } = alertFor(s.last, v.state, gapMin);
        if (s.last !== keep) { s.last = keep; dirty = true; }
        if (!kind || !s.prefs[kind] || (s.prefs.quiet && isNight(r.now))) continue;
        if (r.now - (s.sentAt || 0) < 90000 && s.sentKind === kind) continue;   // never repeat the same alert within 90 s
        const w = wording(v, r.now, s.cfg.gate.label, kind);
        const out = await sendPush(s, { title: w.title.charAt(0).toUpperCase() + w.title.slice(1), body: w.body, tag: 'gatewatch-' + crypto.createHash('sha1').update(s.key).digest('hex').slice(0, 8), state: v.state });
        if (out === 'gone') { subs = subs.filter((x) => x.endpoint !== s.endpoint); dirty = true; } else if (out === 'ok') { s.sentAt = r.now; s.sentKind = kind; dirty = true; }
      }
    }
    if (dirty) saveSubs();
  } finally { busy = false; }
}
function start(status) {
  loadKeys();
  const t = setInterval(() => { if (loadSubs().length) tick(status).catch(() => {}); }, 30000);
  t.unref();
}

module.exports = { publicKey, subscribe, unsubscribe, test, start, tick, _internals: { encrypt, vapidHeader, judge, alertFor, wording, loadKeys, allowedEndpoint, isNight } };
