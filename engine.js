// Turns timetable and live train data into "when does each train reach the gate"
// and from that a gate state. Pure functions, no network.
'use strict';

const MIN = 60000;
const IST_OFFSET_MIN = 330;

// "YYYY-MM-DD" in IST for an epoch time.
function istDate(ms) {
  return new Date(ms + IST_OFFSET_MIN * MIN).toISOString().slice(0, 10);
}
function istMidnight(dateStr) {
  return Date.parse(dateStr + 'T00:00:00+05:30');
}
function addDays(dateStr, n) {
  return istDate(istMidnight(dateStr) + n * 1440 * MIN + 12 * 60 * MIN);
}

// Accepts "HH:MM", "HH:MM:SS", an ISO timestamp, or a number of minutes.
// Returns minutes after IST midnight, or null.
function clockToMin(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number' && isFinite(v)) return v;
  const s = String(v).trim();
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (m) return +m[1] * 60 + +m[2] + (m[3] ? +m[3] / 60 : 0);
  const t = Date.parse(s);
  if (!isNaN(t)) {
    const d = new Date(t + IST_OFFSET_MIN * MIN);
    return d.getUTCHours() * 60 + d.getUTCMinutes();
  }
  return null;
}

/**
 * Scheduled gate passes from a "trains between X and Y" list.
 * @param trains   data.trains from the API
 * @param frac     how far the gate is from X towards Y, 0..1
 * @param dateStr  the date the list was requested for (date at X)
 * @param dirLabel text such as "towards Malleswaram"
 */
function passesFromBetween(trains, frac, dateStr, dirLabel) {
  const out = [];
  const day0 = istMidnight(dateStr);
  for (const t of trains || []) {
    const dep = clockToMin(t.from && (t.from.departure ?? t.from.arrival));
    let arr = clockToMin(t.to && (t.to.arrival ?? t.to.departure));
    if (dep == null || arr == null) continue;
    const dFrom = Number(t.from.day);
    const dTo = Number(t.to.day);
    if (isFinite(dFrom) && isFinite(dTo) && dTo > dFrom) arr += (dTo - dFrom) * 1440;
    else if (arr < dep) arr += 1440;
    const info = t.train || t;
    const hint = t.live && isFinite(Number(t.live.delayMinutes)) ? Number(t.live.delayMinutes) : null;
    out.push({
      number: String(info.number ?? info.trainNumber ?? ''),
      name: info.name ?? info.trainName ?? '',
      type: info.type ?? '',
      direction: dirLabel,
      fromCode: t.from.code,
      toCode: t.to.code,
      frac,
      startDate: isFinite(dFrom) && dFrom >= 1 ? addDays(dateStr, -(dFrom - 1)) : dateStr,
      schedMs: day0 + (dep + frac * (arr - dep)) * MIN,
      etaMs: null,
      delayMin: hint,
      source: hint != null ? 'board' : 'timetable',
      dataAgeMin: null,
      passed: false,
    });
  }
  for (const p of out) p.etaMs = p.schedMs + (p.delayMin || 0) * MIN;
  return out;
}

// Refines one pass with that train's live status. Mutates and returns it.
function applyLive(pass, live, nowMs) {
  if (!live) return pass;
  const cur = live.currentLocation || {};
  const delay = [cur.delayMinutes, live.delayMinutes].map(Number).find((n) => isFinite(n));
  const updated = Date.parse(live.lastUpdatedAt || '');
  const age = isNaN(updated) ? null : Math.max(0, (nowMs - updated) / MIN);
  const tracked = live.isLive !== false && delay != null;
  if (!tracked) return pass;

  pass.delayMin = delay;
  pass.etaMs = pass.schedMs + delay * MIN;
  pass.source = 'live';
  pass.dataAgeMin = age == null ? null : Math.round(age);

  // Where the gate sits along this train's route, in km from origin.
  const route = Array.isArray(live.route) ? live.route : [];
  const a = route.find((r) => r.stationCode === pass.fromCode);
  const b = route.find((r) => r.stationCode === pass.toCode);
  const da = a ? Number(a.distance) : NaN;
  const db = b ? Number(b.distance) : NaN;
  const pos = Number(cur.distanceFromOriginKm);
  if (isFinite(da) && isFinite(db) && db > da && isFinite(pos)) {
    const gateKm = da + pass.frac * (db - da);
    pass.kmAway = +(gateKm - pos).toFixed(1);
    if (pos > gateKm + 0.3) {
      pass.passed = true;
    } else if (pos >= da && Number(cur.speedKmh) > 10 && age != null && age < 5) {
      // Between the two stations and moving: use distance and speed directly.
      pass.etaMs = updated + ((gateKm - pos) / Number(cur.speedKmh)) * 60 * MIN;
      pass.source = 'live-position';
    }
  }
  return pass;
}

/**
 * @returns {{state:'closed'|'soon'|'open', confidence:'high'|'medium'|'low', train, minutes, reason}}
 */
function evaluate(passes, nowMs, opts = {}) {
  const lead = (opts.lead ?? 5) * MIN;
  const clear = (opts.clear ?? 2) * MIN;
  const soon = (opts.soon ?? 10) * MIN;
  const active = passes
    .filter((p) => !p.passed && p.etaMs + clear >= nowMs)
    .sort((x, y) => x.etaMs - y.etaMs);

  const conf = (p) => {
    if (p.source === 'live-position') return 'high';
    if (p.source === 'live') return p.dataAgeMin != null && p.dataAgeMin <= 10 ? 'medium' : 'low';
    return 'low';
  };

  const first = active[0];
  if (!first) {
    return { state: 'open', confidence: 'low', train: null, minutes: null, reason: 'No more listed trains today.' };
  }
  const closeAt = first.etaMs - lead;
  const mins = Math.round((first.etaMs - nowMs) / MIN);
  if (nowMs >= closeAt) {
    return {
      state: 'closed',
      confidence: conf(first),
      train: first,
      minutes: mins,
      reason: mins >= 0 ? `Train expected at the gate in ${mins} min.` : 'Train is passing or has just passed.',
    };
  }
  if (closeAt - nowMs <= soon) {
    return {
      state: 'soon',
      confidence: conf(first),
      train: first,
      minutes: mins,
      reason: `Gate likely to close in about ${Math.max(1, Math.round((closeAt - nowMs) / MIN))} min.`,
    };
  }
  // "Open" is only as trustworthy as our knowledge of the next train.
  return {
    state: 'open',
    confidence: conf(first) === 'low' ? 'low' : 'medium',
    train: first,
    minutes: mins,
    reason: `Next listed train in about ${mins} min.`,
  };
}

module.exports = { MIN, istDate, istMidnight, addDays, clockToMin, passesFromBetween, applyLive, evaluate };
