// Works out which trains on the NTES live boards will cross the gate, and when.
'use strict';

const ntes = require('./ntes');
const { distM } = require('./osm');
const { MIN } = require('./engine');

const BOARD_HOURS = 4;
const MAX_NEW_SCHEDULES = 12; // per refresh, to keep the load on NTES small
const MAX_RUNNING = 4;        // trains whose real position is checked per refresh (the ones nearest the gate)
const IST = 330 * MIN;

// Trains seen on an earlier refresh, kept until they are past the gate. A train
// drops off a station's board once it leaves that station, which is exactly when
// it is heading for the gate.
const rememberedByGate = new Map(); // one memory per gate and station pair
const noBoard = new Map();          // station code -> when it was last found to have no live board

// Clock minutes -> the absolute time nearest to "ref" with that clock reading (IST).
function nearestTime(clockMin, ref) {
  const dayStart = Math.floor((ref + IST) / (1440 * MIN)) * 1440 * MIN - IST;
  let best = null;
  for (const d of [-1, 0, 1]) {
    const t = dayStart + d * 1440 * MIN + clockMin * MIN;
    if (best == null || Math.abs(t - ref) < Math.abs(best - ref)) best = t;
  }
  return best;
}

/**
 * Where the gate falls in a train's journey.
 * @returns null if the train does not cross the gate, else
 *   { gateOffset (journey minutes), towards: 'A'|'B', first, second }
 */
function locateGate(stops, gate, sideA, sideB) {
  const inA = new Map(sideA.map((s) => [s.code, s]));
  const inB = new Map(sideB.map((s) => [s.code, s]));
  let best = null;
  stops.forEach((st, i) => {
    stops.forEach((su, j) => {
      if (j <= i) return;
      const ab = inA.has(st.code) && inB.has(su.code);
      const ba = inB.has(st.code) && inA.has(su.code);
      if (!ab && !ba) return;
      if (!best || j - i < best.j - best.i) best = { i, j, towards: ab ? 'B' : 'A' };
    });
  });
  if (!best) return null;
  const first = stops[best.i];
  const second = stops[best.j];
  const p1 = inA.get(first.code) || inB.get(first.code);
  const p2 = inA.get(second.code) || inB.get(second.code);
  const dep = first.dep ?? first.arr;
  const arr = second.arr ?? second.dep;
  if (dep == null || arr == null || arr < dep) return null;
  const d1 = distM(p1, gate);
  const d2 = distM(gate, p2);
  const frac = d1 / (d1 + d2);
  return { gateOffset: dep + frac * (arr - dep), towards: best.towards, first, second, frac, gateKm: gateKmOf(first, second, frac) };
}

// ---------- learning the line ----------
// Many fast trains skip every station near the gate (e.g. non-stop between a
// junction and a town 60 km away). To place them, each train that does stop on
// both sides teaches us a "line position" for all of its stops: kilometres from
// the gate, negative on side A and positive on side B. Any train whose stops go
// from negative to positive (or back) crosses the gate.

const fs = require('fs');
const path = require('path');
const CACHE_DIR = process.env.CACHE_DIR || path.join(__dirname, 'cache');
const lineFile = (gateKey) => path.join(CACHE_DIR, 'line-' + gateKey.replace(/[^A-Za-z0-9.]+/g, '_') + '.json');

function loadLine(gateKey) {
  try {
    return JSON.parse(fs.readFileSync(lineFile(gateKey), 'utf8'));
  } catch {
    return {};
  }
}

// Adds what one train's stop list teaches. Returns true if anything new was learned.
function learnLine(line, stops, loc) {
  const a = loc.first.km;
  const b = loc.second.km;
  if (a == null || b == null || b <= a) return false;
  const gateKm = a + loc.frac * (b - a);
  const sign = loc.towards === 'B' ? 1 : -1;
  let changed = false;
  for (const st of stops) {
    if (st.km == null) continue;
    const x = +(sign * (st.km - gateKm)).toFixed(1);
    const known = line[st.code];
    if (known == null) {
      line[st.code] = x;
      changed = true;
    } else if (Math.sign(known) !== Math.sign(x) && Math.abs(known) > 3 && Math.abs(x) > 3) {
      line[st.code] = 0; // reachable from both sides: not usable for placing trains
      changed = true;
    }
  }
  return changed;
}

// Kilometre mark of the gate along this train's own route (null if the stop list has no distances).
function gateKmOf(first, second, frac) {
  return first.km == null || second.km == null ? null : first.km + frac * (second.km - first.km);
}

function locateByLine(stops, line) {
  const known = stops.filter((st) => line[st.code]);
  for (let i = 0; i + 1 < known.length; i++) {
    const x1 = line[known[i].code];
    const x2 = line[known[i + 1].code];
    if (x1 * x2 >= 0) continue;
    const dep = known[i].dep ?? known[i].arr;
    const arr = known[i + 1].arr ?? known[i + 1].dep;
    if (dep == null || arr == null || arr < dep) return null;
    const frac = Math.abs(x1) / (Math.abs(x1) + Math.abs(x2));
    return { gateOffset: dep + frac * (arr - dep), towards: x2 > 0 ? 'B' : 'A', first: known[i], second: known[i + 1], frac, gateKm: gateKmOf(known[i], known[i + 1], frac) };
  }
  return null;
}

// ---------- real speeds seen near the gate ----------
const speedFile = (gateKey) => path.join(CACHE_DIR, 'speed-' + gateKey.replace(/[^A-Za-z0-9.]+/g, '_') + '.json');
const speedsByGate = new Map();
function loadSpeeds(gateKey) {
  if (speedsByGate.has(gateKey)) return speedsByGate.get(gateKey);
  let v = null;
  try { v = JSON.parse(fs.readFileSync(speedFile(gateKey), 'utf8')); } catch {}
  if (!v || !v.train || !v.dir) v = { train: {}, dir: { A: [], B: [] } };
  v.file = speedFile(gateKey);
  speedsByGate.set(gateKey, v);
  return v;
}
const median = (list) => {
  if (!list || list.length < 3) return null;
  const a = [...list].sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)];
};
function rememberSpeed(speeds, number, dir, kmh) {
  const v = Math.round(kmh);
  speeds.train[number] = speeds.train[number] ? Math.round((speeds.train[number] + v) / 2) : v;
  speeds.dir[dir] = [...(speeds.dir[dir] || []), v].slice(-40);
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(speeds.file, JSON.stringify({ train: speeds.train, dir: speeds.dir }));
  } catch {}
}

// ---------- confirming a train against its real position ----------
// How far the train still is from the gate (km, negative once it is past), judged from
// the station it last reported at. Null when that station cannot be placed.
function kmToGate(run, meta, line) {
  if (!run || !run.code) return null;
  const st = meta.stops.find((x) => x.code === run.code);
  if (st && st.km != null && meta.loc.gateKm != null) return meta.loc.gateKm - st.km;
  const x = line[run.code];
  if (x) return meta.loc.towards === 'B' ? -x : x;
  return null;
}

// Adjusts one pass using where the train really is. Returns nothing; edits p.
function applyRunning(p, meta, run, line, now, track, speeds) {
  if (!run) return;
  if (run.kind === 'cancelled') { p.cancelled = true; p.note = 'Cancelled'; return; }
  const { first, second } = meta.loc;
  const legKm = first.km != null && second.km != null ? second.km - first.km : null;
  const legMin = (second.arr ?? second.dep) - (first.dep ?? first.arr);
  // timetables pad the run into big stations, so keep the assumed speed within sensible bounds
  let speed = Math.min(90, Math.max(40, legKm && legMin > 0 ? legKm / (legMin / 60) : 50));
  const name = (run.station || run.code || '').replace(/\b([A-Z])([A-Z]+)/g, (m, a, b) => a + b.toLowerCase());
  const at = run.atMs ? new Date(run.atMs + IST).toISOString().slice(11, 16) : '';
  if (run.kind === 'notstarted') {
    const d = meta.loc.gateKm;                          // distance from its first station
    if (d != null) p.etaMs = Math.max(p.etaMs, now + (d / speed) * 60 * MIN + MIN);
    p.note = 'Not started yet';
    p.held = true;
    return;
  }
  const d = kmToGate(run, meta, line);
  if (d == null) return;
  // Better than the timetable: the speed this train (or, failing that, trains in this
  // direction) was actually seen doing near this gate on earlier runs.
  const known = speeds ? speeds.train[p.number] || median(speeds.dir[meta.loc.towards]) : null;
  if (known) speed = known;
  // Two reports from different stations give the train's real speed, which beats the timetable's.
  if (track && run.atMs) {
    const prev = track.find((t) => t.code !== run.code);
    if (prev && run.kind === 'departed' && run.atMs > prev.atMs && prev.d > d) {
      const seen = (prev.d - d) / ((run.atMs - prev.atMs) / (60 * MIN));
      if (seen >= 25 && seen <= 130) {
        speed = known ? (seen + known) / 2 : seen;      // today's pace, steadied by earlier days
        const isNew = !track.length || track[0].code !== run.code;
        if (speeds && isNew && prev.d <= 30) rememberSpeed(speeds, p.number, meta.loc.towards, seen);   // once per station
      }
    }
    if (!track.length || track[0].code !== run.code) track.unshift({ code: run.code, atMs: run.atMs, d });
    track.length = Math.min(track.length, 3);
  }
  if (d < 0) { p.passed = true; p.note = `Already past the gate (${run.kind === 'arrived' ? 'reached' : 'left'} ${name} ${at})`.trim(); return; }
  const travelMs = (d / speed) * 60 * MIN;
  // Has it cleared its last booked stop before the gate? Only then is the rest of the run
  // non-stop, so only then can the gate be timed from where the train is now.
  const dFirst = kmToGate({ code: first.code }, meta, line);
  const nonStop = dFirst != null && d <= dFirst + 0.3;
  if (!nonStop) {
    // Still has a booked stop (or more) before the gate: keep the board's forecast, which
    // includes those halts. Just never earlier than the train could physically arrive.
    p.etaMs = Math.max(p.etaMs, (run.atMs || now) + (d / 100) * 60 * MIN);
    p.note = run.kind === 'departed' ? `Left ${name} ${at}`.trim() : `At ${name}${at ? ' since ' + at : ''}`;
    return;
  }
  if (run.kind === 'departed' && run.atMs) {
    if (d <= 15) {                                      // close enough to time it from the real departure
      p.etaMs = run.atMs + travelMs;
      p.source = 'live-position';
      p.confirmed = true;
    } else {
      p.etaMs = Math.max(p.etaMs, run.atMs + (d / 100) * 60 * MIN);   // cannot get here faster than 100 km/h
    }
    p.note = `Left ${name} ${at}`.trim();
  } else {                                              // standing at a station: it cannot reach the gate sooner than this
    // While it stands there nobody can say when it will move, so the gate is shown as
    // "about to close", not "closed": the estimate stays a little over 3 minutes ahead.
    const soonest = now + travelMs + 3.5 * MIN;
    const scheduledStop = meta.stops.some((x) => x.code === run.code);
    // A booked halt right next to the gate is short, and the gate is normally kept shut
    // through it: count the train as arriving, not as "waiting". Once it has overstayed the
    // booked halt by 3 minutes it is being held, and is treated like any other held train.
    const stopHere = meta.stops.find((x) => x.code === run.code);
    const haltMin = stopHere && stopHere.arr != null && stopHere.dep != null ? Math.max(1, stopHere.dep - stopHere.arr) : 1;
    if (run.atMs) p.waitSince = run.atMs;
    if (scheduledStop && d <= 3 && run.atMs && now - run.atMs < (haltMin + 3) * MIN) {
      p.etaMs = now + travelMs;
      p.held = true;
      p.atStop = true;
      p.note = `At ${name}${at ? ' since ' + at : ''}, ${d.toFixed(1)} km away`;
      return;
    }
    // A booked stop has a meaningful departure forecast; an unplanned wait does not.
    p.etaMs = scheduledStop ? Math.max(p.etaMs, soonest) : soonest;
    p.held = true;
    if (d <= 3 && p.etaMs === soonest) p.waitKm = +d.toFixed(1);   // parked close by: can reach the gate within minutes of moving
    p.note = `At ${name}${at ? ' since ' + at : ''}`;
  }
}

// The trains being followed are also kept on disk, so a restart (for an update, say)
// does not forget a train that has already dropped off the station boards.
const memFile = (gateKey) => path.join(CACHE_DIR, 'trains-' + gateKey.replace(/[^A-Za-z0-9.]+/g, '_') + '.json');
function loadRemembered(gateKey, now) {
  const map = new Map();
  try {
    const j = JSON.parse(fs.readFileSync(memFile(gateKey), 'utf8'));
    if (now - j.at < 60 * MIN) {
      for (const [k, r] of j.list) if (r && r.pass && r.meta && r.pass.etaMs > now - 30 * MIN) map.set(k, r);
    }
  } catch {}
  return map;
}
function saveRemembered(gateKey, remembered, now) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(memFile(gateKey), JSON.stringify({ at: now, list: [...remembered] }));
  } catch {}
}

async function getPasses(cfg, now) {
  const { gate, s1, s2 } = cfg;
  const sideA = cfg.sideA && cfg.sideA.length ? cfg.sideA : [s1];
  const sideB = cfg.sideB && cfg.sideB.length ? cfg.sideB : [s2];
  const warnings = [];
  const gateKey = [gate.lat.toFixed(5), gate.lng.toFixed(5), s1.code, s2.code].join('|');
  if (!rememberedByGate.has(gateKey)) rememberedByGate.set(gateKey, loadRemembered(gateKey, now));
  const remembered = rememberedByGate.get(gateKey);

  // Small stations often have no live board. Then use the next station along the line on
  // that side, so the gate is not wrongly shown as having no trains.
  const boards = [];
  for (const [primary, side] of [[s1, sideA], [s2, sideB]]) {
    const candidates = [primary, ...side.filter((s) => s.code !== primary.code)].slice(0, 6);
    let got = null;
    for (const s of candidates) {
      if (Date.now() - (noBoard.get(s.code) || 0) < 6 * 60 * MIN) continue;
      const b = await ntes.board(s.code, '', BOARD_HOURS);
      if (b.recognised) { got = { station: s, ...b }; break; }
      noBoard.set(s.code, Date.now());
    }
    // Express trains only appear on the boards of stations where they stop, so also read
    // the nearest junction on this side when it is not the station already used.
    const jn = side.find((s) => /junction|\bjn\b/i.test(s.name || ''));
    if (jn && (!got || got.station.code !== jn.code) && Date.now() - (noBoard.get(jn.code) || 0) >= 6 * 60 * MIN) {
      const b = await ntes.board(jn.code, '', BOARD_HOURS);
      if (b.recognised) boards.push({ station: jn, ...b }); else noBoard.set(jn.code, Date.now());
    }
    if (got) boards.push(got);
    else if (!boards.length) warnings.push(`The railway has no live board for ${primary.name || primary.code} or the stations near it, so trains from that side may be missing.`);
  }

  // One entry per train and station, nearest in time first.
  const sightings = [];
  for (const b of boards) {
    for (const t of b.trains) {
      const cell = t.departure.expectedMin != null ? t.departure : t.arrival;
      if (cell.expectedMin == null) continue;
      sightings.push({
        train: t,
        station: b.station,
        fetchedAt: b.fetchedAt,
        useDep: cell === t.departure,
        expMs: nearestTime(cell.expectedMin, now + 2 * 60 * MIN),
        delayMin: cell.scheduledMin == null ? null : ((cell.expectedMin - cell.scheduledMin + 2160) % 1440) - 720,
      });
    }
  }
  sightings.sort((a, b) => a.expMs - b.expMs);

  // 1. Get each train's stop list (a few new ones per refresh).
  let fetched = 0;
  let pending = 0;
  const stopsOf = new Map();
  for (const s of sightings) {
    const num = s.train.number;
    if (stopsOf.has(num)) continue;
    let stops = ntes.cachedSchedule(num);
    if (!stops) {
      if (fetched >= MAX_NEW_SCHEDULES) {
        pending++;
        continue;
      }
      try {
        stops = await ntes.schedule(num);
        fetched++;
      } catch (e) {
        warnings.push(`Could not read the stops of train ${num}.`);
        continue;
      }
    }
    stopsOf.set(num, stops);
  }

  // 2. Learn the line from trains that stop on both sides of the gate.
  const line = loadLine(gateKey);
  let learned = false;
  for (const stops of stopsOf.values()) {
    const loc = locateGate(stops, gate, sideA, sideB);
    if (loc && learnLine(line, stops, loc)) learned = true;
  }
  if (learned) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(lineFile(gateKey), JSON.stringify(line));
  }

  // 3. Place every train on the line.
  const seenNow = new Set();
  for (const s of sightings) {
    const num = s.train.number;
    const stops = stopsOf.get(num);
    if (!stops) continue;
    const loc = locateGate(stops, gate, sideA, sideB) || locateByLine(stops, line);
    if (!loc) continue;
    const at = stops.find((x) => x.code === s.station.code);
    if (!at) continue;
    const atOffset = s.useDep ? at.dep ?? at.arr : at.arr ?? at.dep;
    if (atOffset == null) continue;
    let etaMs = s.expMs + (loc.gateOffset - atOffset) * MIN;
    const key = num + '|' + (s.train.startDate || '');
    // The board's forecast wobbles by a minute or so between refreshes. Hold the earlier
    // figure unless it has really moved (2 minutes or more), so the answer does not flicker.
    const before = remembered.get(key);
    if (before && Math.abs(etaMs - before.pass.etaMs) < 2 * MIN) etaMs = before.pass.etaMs;
    // Two sightings of one train (one per station): prefer the station it has not reached yet on its way to the gate, i.e. the later-fetched and closer one.
    const prev = seenNow.has(key) ? remembered.get(key) : null;
    const closeness = Math.abs(loc.gateOffset - atOffset);
    if (prev && prev.closeness <= closeness) continue;
    seenNow.add(key);
    remembered.set(key, {
      closeness,
      seenAt: s.fetchedAt,
      meta: { stops, loc },
      gone: (remembered.get(key) || {}).gone,
      track: (remembered.get(key) || {}).track,
      fix: (remembered.get(key) || {}).fix,
      closedAt: (remembered.get(key) || {}).closedAt,
      closedEta: (remembered.get(key) || {}).closedEta,
      pass: {
        number: num,
        startDate: s.train.startDate || null,
        name: s.train.name,
        direction: 'towards ' + (loc.towards === 'B' ? s2.name || s2.code : s1.name || s1.code),
        to: loc.towards, // 'A' = towards station 1, 'B' = towards station 2
        schedMs: etaMs - (s.delayMin || 0) * MIN,
        etaMs,
        delayMin: s.delayMin,
        source: 'live',
        via: s.station.code,
        passed: false,
      },
    });
  }
  if (pending) warnings.push(`Still learning the routes of ${pending} later trains; refresh again in a minute.`);

  let passes = [];
  const recOf = new Map();
  for (const [key, r] of remembered) {
    // A train known to be standing somewhere on its way here is kept (and kept under watch)
    // however late it gets; otherwise its eventual departure would go unnoticed.
    const standing = r.fix && r.fix.kind === 'held' && now - r.fix.at < 5 * MIN && r.pass.etaMs > now - 180 * MIN;
    if (r.pass.etaMs < now - 30 * MIN && !standing) {
      remembered.delete(key);
      continue;
    }
    if (r.gone) continue;                      // confirmed past the gate, or cancelled
    const p = { ...r.pass };
    p.dataAgeMin = Math.round((now - r.seenAt) / MIN);
    if (!seenNow.has(key)) p.source = 'board'; // no longer listed: last known estimate
    passes.push(p);
    recOf.set(p, r);
  }

  // 4. For the trains nearest the gate, check where they really are.
  const isStanding = (r) => !!(r && r.fix && r.fix.kind === 'held' && now - r.fix.at < 5 * MIN);
  const due = passes
    .filter((p) => p.startDate && ((p.etaMs > now - 10 * MIN && p.etaMs < now + 25 * MIN) || isStanding(recOf.get(p))))
    .sort((a, b) => (isStanding(recOf.get(a)) ? 0 : Math.abs(a.etaMs - now)) - (isStanding(recOf.get(b)) ? 0 : Math.abs(b.etaMs - now)))
    .slice(0, MAX_RUNNING);
  // What was last learned about a train is kept and reused whenever a fresh check is not
  // made (or fails), so a train never slips back from "confirmed" to the rougher forecast.
  const reuse = (p, r) => {
    const f = r.fix;
    if (!f) return;
    if (f.kind === 'confirmed' && now - f.at < 20 * MIN) {
      p.etaMs = f.etaMs; p.source = 'live-position'; p.confirmed = true; p.note = f.note;
      p.delayMin = Math.round((p.etaMs - p.schedMs) / MIN);
    } else if (f.kind === 'held' && now - f.at < 5 * MIN) {
      p.etaMs = f.waitKm != null ? now + f.ahead : Math.max(p.etaMs, now + f.ahead);
      p.held = true; p.note = f.note; if (f.waitKm != null) p.waitKm = f.waitKm;
    } else if (f.kind === 'bound' && now - f.at < 20 * MIN) {
      p.etaMs = Math.max(p.etaMs, f.minEta); p.note = f.note;
    }
  };
  const dueSet = new Set(due);
  for (const p of passes) if (!dueSet.has(p)) reuse(p, recOf.get(p));
  for (const p of due) {
    const r = recOf.get(p);
    try {
      r.track = r.track || [];
      const close = p.etaMs - now < 8 * MIN && p.etaMs - now > -3 * MIN;   // close trains are re-checked more often
      applyRunning(p, r.meta, await ntes.running(p.number, p.startDate, close ? 25000 : 60000), line, now, r.track, loadSpeeds(gateKey));
    } catch (e) {
      if (/human check/.test(e.message)) { warnings.push(e.message); break; }
      reuse(p, r);                             // could not check this time: keep what was last learned
      continue;
    }
    r.fix = p.confirmed ? { kind: 'confirmed', etaMs: p.etaMs, note: p.note, at: now }
      : p.held ? { kind: 'held', ahead: p.etaMs - now, waitKm: p.waitKm, note: p.note, at: now }
      : p.note ? { kind: 'bound', minEta: p.etaMs, note: p.note, at: now } : null;
    if (p.passed || p.cancelled) { r.gone = true; if (p.passed) { r.goneAt = now; r.goneNote = p.note; } }
    else if (p.etaMs !== r.pass.etaMs) p.delayMin = Math.round((p.etaMs - p.schedMs) / MIN);   // lateness now follows the real position
  }
  passes = passes.filter((p) => !p.passed && !p.cancelled);
  // The answer must not step backwards. Once a train has put the gate at "closed", it stays
  // closed for that train (up to 10 minutes) even if the train is then found standing nearby
  // or its time slips a little. A big slip (6+ minutes, train not nearby) is a real change.
  const leadMs = (Number(cfg.lead) || 3) * MIN;
  for (const p of passes) {
    const r = recOf.get(p);
    if (!r) continue;
    if (p.etaMs - leadMs <= now) {
      if (!r.closedAt) r.closedAt = now;
      r.closedEta = p.etaMs;
      continue;
    }
    if (!r.closedAt) continue;
    const slipped = p.etaMs - r.closedEta;
    // A train found standing keeps "closed" only briefly (3 minutes): after that nobody knows
    // when it will move, and the gate is most likely open again until it does.
    const keep = p.held ? now - r.closedAt < 3 * MIN : now - r.closedAt < 10 * MIN && slipped < 6 * MIN;
    if (keep) {
      p.etaMs = now + leadMs - 20000;       // still inside the closed window
      p.stuck = true;
      delete p.waitKm;
    } else {
      r.closedAt = null;                    // released: it really is later, or it has waited too long
    }
  }
  passes.sort((a, b) => a.etaMs - b.etaMs);
  // Trains confirmed past the gate in the last few minutes, newest first (explains a countdown that jumps).
  const recent = [...remembered.values()]
    .filter((r) => r.goneAt && now - r.goneAt < 6 * MIN)
    .sort((a, b) => b.goneAt - a.goneAt)
    .map((r) => ({ number: r.pass.number, name: r.pass.name, note: r.goneNote, atMs: r.goneAt }));
  const fast = passes.some((p) => p.etaMs - now < 8 * MIN && p.etaMs - now > -3 * MIN);
  saveRemembered(gateKey, remembered, now);
  return { passes, warnings, recent, fast, blind: boards.length === 0, window: { fromMs: now - 30 * MIN, toMs: now + BOARD_HOURS * 60 * MIN } };
}

module.exports = { getPasses, locateGate, locateByLine, learnLine, nearestTime, applyRunning, kmToGate };
