// Finds level crossings near a point, and the stations on each side of them,
// from OpenStreetMap via the Overpass API.
'use strict';

const OVERPASS_URLS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

const R_EARTH = 6371000;
const rad = (d) => (d * Math.PI) / 180;

function distM(a, b) {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.sqrt(h));
}

// Local flat-earth offset of p from origin o, in metres (x east, y north).
function offsetM(o, p) {
  return {
    x: rad(p.lng - o.lng) * R_EARTH * Math.cos(rad(o.lat)),
    y: rad(p.lat - o.lat) * R_EARTH,
  };
}

async function overpass(query) {
  let lastErr;
  for (const url of OVERPASS_URLS) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'gate-watch/0.1',
        },
        body: 'data=' + encodeURIComponent(query),
        signal: AbortSignal.timeout(45000),
      });
      if (!res.ok) throw new Error(`Overpass ${res.status}`);
      return await res.json();
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error('OpenStreetMap lookup failed: ' + lastErr.message);
}

function stationCode(tags) {
  const c = tags.ref || tags['railway:ref'] || tags['ref:IR'] || null;
  return c ? String(c).trim().toUpperCase() : null;
}

/**
 * @returns {Promise<{crossings: Array}>} crossings sorted nearest first, each
 * with the candidate stations on side "a" and side "b" of the track.
 */
async function findCrossings(lat, lng, radiusM = 5000) {
  const q = `[out:json][timeout:40];
node["railway"="level_crossing"](around:${radiusM},${lat},${lng})->.lc;
.lc out body;
way(bn.lc)["railway"="rail"];
out geom;
way(bn.lc)["highway"];
out body;
nwr["railway"~"^(station|halt)$"](around:${radiusM + 25000},${lat},${lng});
out center;`;
  const data = await overpass(q);
  const here = { lat, lng };

  const lcNodes = [];
  const railWays = [];
  const roadWays = [];
  const stations = [];
  for (const el of data.elements || []) {
    const t = el.tags || {};
    if (el.type === 'node' && t.railway === 'level_crossing') {
      lcNodes.push({ id: el.id, lat: el.lat, lng: el.lon });
    } else if (el.type === 'way' && t.railway === 'rail') {
      railWays.push(el);
    } else if (el.type === 'way' && t.highway) {
      roadWays.push(el);
    } else if (t.railway === 'station' || t.railway === 'halt') {
      if (t.station === 'subway' || t.subway === 'yes') continue;
      const p = el.type === 'node' ? { lat: el.lat, lng: el.lon } : el.center && { lat: el.center.lat, lng: el.center.lon };
      if (!p) continue;
      stations.push({ name: t['name:en'] || t.name || '(unnamed)', code: stationCode(t), lat: p.lat, lng: p.lng });
    }
  }

  // A crossing over several tracks is one node per track: merge nodes within 80 m.
  const clusters = [];
  for (const n of lcNodes) {
    const c = clusters.find((c) => distM(c, n) < 80);
    if (c) c.nodeIds.push(n.id);
    else clusters.push({ lat: n.lat, lng: n.lng, nodeIds: [n.id] });
  }

  // Same station is often mapped twice (node + building): keep one per code/name.
  const seen = new Set();
  const uniqStations = stations.filter((s) => {
    const k = s.code || s.name.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  const crossings = clusters.map((c) => {
    // Track direction at the crossing, from the neighbouring nodes of the rail way.
    let dir = null;
    for (const w of railWays) {
      const i = w.nodes.findIndex((id) => c.nodeIds.includes(id));
      if (i < 0) continue;
      const g = w.geometry;
      const p0 = g[Math.max(0, i - 3)];
      const p1 = g[Math.min(g.length - 1, i + 3)];
      const v = offsetM({ lat: p0.lat, lng: p0.lon }, { lat: p1.lat, lng: p1.lon });
      const len = Math.hypot(v.x, v.y);
      if (len > 1) {
        dir = { x: v.x / len, y: v.y / len };
        break;
      }
    }

    const road = roadWays.find((w) => w.nodes && w.nodes.some((id) => c.nodeIds.includes(id)));
    const roadName = road && road.tags ? road.tags['name:en'] || road.tags.name || road.tags.ref || null : null;

    const sides = { a: [], b: [] };
    for (const s of uniqStations) {
      const d = distM(c, s);
      if (d < 150) continue; // crossing is inside the station itself
      const o = offsetM(c, s);
      let side;
      if (dir) {
        const along = o.x * dir.x + o.y * dir.y;
        const cross = Math.abs(-o.x * dir.y + o.y * dir.x);
        // Tracks curve, so allow a widening cone around the track axis.
        if (cross > Math.max(1500, 0.6 * Math.abs(along))) continue;
        side = along >= 0 ? 'a' : 'b';
      } else {
        side = o.y >= 0 ? 'a' : 'b';
      }
      sides[side].push({ ...s, distKm: +(d / 1000).toFixed(2) });
    }
    sides.a.sort((x, y) => x.distKm - y.distKm);
    sides.b.sort((x, y) => x.distKm - y.distKm);

    return {
      lat: c.lat,
      lng: c.lng,
      tracks: c.nodeIds.length,
      roadName,
      roadKind: road && road.tags ? road.tags.highway : null,
      distFromYouKm: +(distM(here, c) / 1000).toFixed(2),
      trackDirectionKnown: !!dir,
      sideA: sides.a.slice(0, 8),
      sideB: sides.b.slice(0, 8),
    };
  });

  crossings.sort((x, y) => x.distFromYouKm - y.distFromYouKm);
  return { crossings: crossings.slice(0, 25) };
}

module.exports = { findCrossings, distM };
