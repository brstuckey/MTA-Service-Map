/* MTA Service Map — geometry helpers.
 *
 * Pure functions for clipping alert overlays to the track section around
 * the affected stations. No dependencies (loaded after lines.js).
 * The marked block is extracted verbatim by dev/clip-test.cjs.
 */
'use strict';

// === CLIP-HELPERS-BEGIN ===
// Work in a local plane (degrees, x scaled by cos(lat)) — plenty accurate
// for clipping city-scale polylines.
const HIT_RADIUS_DEG = 0.004; // ~440 m: station counts as "on" this geometry
const PAD_MIN_DEG = 0.0022;   // ~240 m beyond the outermost affected station
const PAD_FRAC = 0.2;         // or 20% of the affected section, whichever is larger
const END_EPS = 0.0005;       // ~55 m: ring endpoints within this are "the same"

function toPlane(ring, lat0) {
  const k = Math.cos(lat0 * Math.PI / 180);
  return ring.map((c) => [c[0] * k, c[1]]);
}

function nearestOnRing(plane, px, py) {
  let best = null;
  let along = 0;
  for (let i = 0; i < plane.length - 1; i++) {
    const x1 = plane[i][0], y1 = plane[i][1];
    const x2 = plane[i + 1][0], y2 = plane[i + 1][1];
    const dx = x2 - x1, dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    let t = 0;
    if (len2 > 0) {
      t = ((px - x1) * dx + (py - y1) * dy) / len2;
      t = Math.max(0, Math.min(1, t));
    }
    const cx = x1 + t * dx, cy = y1 + t * dy;
    const dist = Math.hypot(px - cx, py - cy);
    const segLen = Math.sqrt(len2);
    if (!best || dist < best.dist) best = { dist: dist, along: along + t * segLen };
    along += segLen;
  }
  return best;
}

function cumLengths(plane) {
  const cum = [0];
  for (let i = 1; i < plane.length; i++) {
    cum.push(
      cum[i - 1] +
        Math.hypot(plane[i][0] - plane[i - 1][0], plane[i][1] - plane[i - 1][1])
    );
  }
  return cum;
}

function pointAt(plane, cum, d) {
  const total = cum[cum.length - 1];
  if (d <= 0) return plane[0];
  if (d >= total) return plane[plane.length - 1];
  let i = 1;
  while (cum[i] < d) i++;
  const x1 = plane[i - 1][0], y1 = plane[i - 1][1];
  const x2 = plane[i][0], y2 = plane[i][1];
  const segLen = cum[i] - cum[i - 1];
  const t = segLen > 0 ? (d - cum[i - 1]) / segLen : 0;
  return [x1 + t * (x2 - x1), y1 + t * (y2 - y1)];
}

function subPath(plane, cum, d0, d1) {
  const out = [pointAt(plane, cum, d0)];
  for (let i = 1; i < plane.length - 1; i++) {
    if (cum[i] > d0 && cum[i] < d1) out.push(plane[i]);
  }
  out.push(pointAt(plane, cum, d1));
  return out;
}

function samePt(a, b) {
  return (
    Math.abs(a[0] - b[0]) < END_EPS && Math.abs(a[1] - b[1]) < END_EPS
  );
}

// BFS over the ring graph; returns the path (ring indices) from `from`
// to `to`, or null when they are not connected.
function ringPath(adj, from, to) {
  if (from === to) return [from];
  const prev = new Map([[from, null]]);
  const queue = [from];
  while (queue.length) {
    const cur = queue.shift();
    for (const nxt of adj[cur]) {
      if (prev.has(nxt)) continue;
      prev.set(nxt, cur);
      if (nxt === to) {
        const path = [to];
        let p = cur;
        while (p !== null) {
          path.unshift(p);
          p = prev.get(p);
        }
        return path;
      }
      queue.push(nxt);
    }
  }
  return null;
}

// Clip one pattern's geometry to the section around `stations`. The
// dataset splits each corridor into consecutive features, so the rings
// are stitched endpoint-to-endpoint and the continuous section between
// the outermost affected stations is returned.
// Returns [[lat,lng], ...] rings, or null when no station lands on it.
function clipPattern(layers, stations) {
  const rings = [];
  layers.forEach((l) => {
    const geom = l.feature && l.feature.geometry;
    if (!geom || !geom.coordinates) return;
    const rs =
      geom.type === 'MultiLineString' ? geom.coordinates : [geom.coordinates];
    rs.forEach((ring) => {
      if (ring && ring.length >= 2) rings.push(ring);
    });
  });
  if (!rings.length) return null;

  const lat0 = stations[0].lat;
  const k = Math.cos(lat0 * Math.PI / 180);
  const planes = rings.map((r) => toPlane(r, lat0));
  const cums = planes.map((p) => cumLengths(p));
  const lengths = cums.map((c) => c[c.length - 1]);

  // hits: arc position of each station that lands on each ring
  const hits = rings.map(() => []);
  stations.forEach((s) => {
    rings.forEach((r, i) => {
      const n = nearestOnRing(planes[i], s.lon * k, s.lat);
      if (n && n.dist <= HIT_RADIUS_DEG) hits[i].push(n.along);
    });
  });
  const hitRings = [];
  hits.forEach((h, i) => {
    if (h.length) hitRings.push(i);
  });
  if (!hitRings.length) return null;

  // adjacency: rings sharing an endpoint
  const adj = rings.map(() => []);
  for (let i = 0; i < rings.length; i++) {
    for (let j = i + 1; j < rings.length; j++) {
      const ai = [rings[i][0], rings[i][rings[i].length - 1]];
      const bj = [rings[j][0], rings[j][rings[j].length - 1]];
      if (
        samePt(ai[0], bj[0]) || samePt(ai[0], bj[1]) ||
        samePt(ai[1], bj[0]) || samePt(ai[1], bj[1])
      ) {
        adj[i].push(j);
        adj[j].push(i);
      }
    }
  }

  // farthest pair of hit rings -> the corridor section between them
  let best = null;
  for (let x = 0; x < hitRings.length; x++) {
    for (let y = x + 1; y < hitRings.length; y++) {
      const path = ringPath(adj, hitRings[x], hitRings[y]);
      if (path && (!best || path.length > best.path.length)) {
        best = { path: path, u: hitRings[x], v: hitRings[y] };
      }
    }
  }

  const toLatLng = (pts) => pts.map((pt) => [pt[1], pt[0] / k]);
  const out = [];

  if (!best) {
    // hits on disconnected rings: clip each around its own stations
    hitRings.forEach((i) => {
      const d0 = Math.min.apply(null, hits[i]);
      const d1 = Math.max.apply(null, hits[i]);
      const pad = Math.max(PAD_MIN_DEG, (d1 - d0) * PAD_FRAC);
      out.push(
        toLatLng(
          subPath(planes[i], cums[i],
            Math.max(0, d0 - pad), Math.min(lengths[i], d1 + pad))
        )
      );
    });
    return out;
  }

  const path = best.path;
  path.forEach((ri, pos) => {
    const first = pos === 0;
    const last = pos === path.length - 1;
    let d0 = 0;
    let d1 = lengths[ri];
    if (first && last) {
      d0 = Math.max(0, Math.min.apply(null, hits[ri]) - PAD_MIN_DEG);
      d1 = Math.min(lengths[ri], Math.max.apply(null, hits[ri]) + PAD_MIN_DEG);
    } else if (first) {
      const nxt = rings[path[1]];
      const connAtStart =
        samePt(rings[ri][0], nxt[0]) ||
        samePt(rings[ri][0], nxt[nxt.length - 1]);
      if (connAtStart) {
        d1 = Math.min(lengths[ri], Math.max.apply(null, hits[ri]) + PAD_MIN_DEG);
      } else {
        d0 = Math.max(0, Math.min.apply(null, hits[ri]) - PAD_MIN_DEG);
      }
    } else if (last) {
      const prv = rings[path[path.length - 2]];
      const connAtStart =
        samePt(rings[ri][0], prv[0]) ||
        samePt(rings[ri][0], prv[prv.length - 1]);
      if (connAtStart) {
        d1 = Math.min(lengths[ri], Math.max.apply(null, hits[ri]) + PAD_MIN_DEG);
      } else {
        d0 = Math.max(0, Math.min.apply(null, hits[ri]) - PAD_MIN_DEG);
      }
    }
    // interior rings: full extent
    out.push(toLatLng(subPath(planes[ri], cums[ri], d0, d1)));
  });
  return out;
}
// === CLIP-HELPERS-END ===