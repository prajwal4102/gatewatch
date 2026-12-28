// Works out which trains on the NTES live boards will cross the gate, and when.
'use strict';

const ntes = require('./ntes');
const { distM } = require('./osm');
const { MIN } = require('./engine');

const BOARD_HOURS = 4;
const MAX_NEW_SCHEDULES = 12; // per refresh, to keep the load on NTES small
const IST = 330 * MIN;

// Trains seen on an earlier refresh, kept until they are past the gate. A train
// drops off a station's board once it leaves that station, which is exactly when
// it is heading for the gate.
const rememberedByGate = new Map(); // one memory per gate and station pair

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
  return { gateOffset: dep + (d1 / (d1 + d2)) * (arr - dep), towards: best.towards, first, second, frac: d1 / (d1 + d2) };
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

function locateByLine(stops, line) {
  const known = stops.filter((st) => line[st.code]);
  for (let i = 0; i + 1 < known.length; i++) {
    const x1 = line[known[i].code];
    const x2 = line[known[i + 1].code];
    if (x1 * x2 >= 0) continue;
    const dep = known[i].dep ?? known[i].arr;
    const arr = known[i + 1].arr ?? known[i + 1].dep;
    if (dep == null || arr == null || arr < dep) return null;
    return { gateOffset: dep + (Math.abs(x1) / (Math.abs(x1) + Math.abs(x2))) * (arr - dep), towards: x2 > 0 ? 'B' : 'A', first: known[i], second: known[i + 1] };
  }
  return null;
}

async function getPasses(cfg, now) {
  const { gate, s1, s2 } = cfg;
  const sideA = cfg.sideA && cfg.sideA.length ? cfg.sideA : [s1];
  const sideB = cfg.sideB && cfg.sideB.length ? cfg.sideB : [s2];
  const warnings = [];
  const gateKey = [gate.lat.toFixed(5), gate.lng.toFixed(5), s1.code, s2.code].join('|');
  if (!rememberedByGate.has(gateKey)) rememberedByGate.set(gateKey, new Map());
  const remembered = rememberedByGate.get(gateKey);

  const boards = [];
  for (const s of [s1, s2]) {
    const b = await ntes.board(s.code, '', BOARD_HOURS);
    if (!b.recognised) warnings.push(`NTES did not return a board for ${s.code}.`);
    boards.push({ station: s, ...b });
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
    const etaMs = s.expMs + (loc.gateOffset - atOffset) * MIN;
    const key = num + '|' + (s.train.startDate || '');
    // Two sightings of one train (one per station): prefer the station it has not reached yet on its way to the gate, i.e. the later-fetched and closer one.
    const prev = seenNow.has(key) ? remembered.get(key) : null;
    const closeness = Math.abs(loc.gateOffset - atOffset);
    if (prev && prev.closeness <= closeness) continue;
    seenNow.add(key);
    remembered.set(key, {
      closeness,
      seenAt: s.fetchedAt,
      pass: {
        number: num,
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

  const passes = [];
  for (const [key, r] of remembered) {
    if (r.pass.etaMs < now - 30 * MIN) {
      remembered.delete(key);
      continue;
    }
    const p = { ...r.pass };
    p.dataAgeMin = Math.round((now - r.seenAt) / MIN);
    if (!seenNow.has(key)) p.source = 'board'; // no longer listed: last known estimate
    passes.push(p);
  }
  passes.sort((a, b) => a.etaMs - b.etaMs);
  return { passes, warnings, window: { fromMs: now - 30 * MIN, toMs: now + BOARD_HOURS * 60 * MIN } };
}

module.exports = { getPasses, locateGate, locateByLine, learnLine, nearestTime };
