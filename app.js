/* MTA Service Map — Leaflet app.
 *
 * Public API for later edits (usable from the browser console):
 *   mtaMap.highlight(['4-5-6'])   // emphasize patterns, dim the rest, zoom to fit
 *   mtaMap.highlight(['E','A-C']) // accepts an array or a single pattern
 *   mtaMap.clear()                // restore default styling and view
 *   mtaMap.layers                 // map of pattern name -> Leaflet layer group
 *   mtaMap.alerts                 // latest /api/alerts payload
 *   mtaMap.refreshAlerts()        // re-fetch service alerts and redraw
 */
(function () {
  'use strict';

  const DEFAULT_STYLE = { weight: 3.5, opacity: 0.9 };
  const HIGHLIGHT_STYLE = { weight: 6, opacity: 1 };
  const DIM_STYLE = { weight: 3, opacity: 0.12 };
  const CENTER = [40.7359, -73.9911];

  // Service-alert overlay styles. Disruptions and no-service get clearly
  // different treatments: colored dashes vs. dark dashes + X markers.
  const ALERT_STYLES = {
    disruption: { color: '#AD1457', dashArray: '10 8', weight: 6, opacity: 0.9 },
    no_service: { color: '#212121', dashArray: '3 7', weight: 6, opacity: 0.95 },
  };
  const BUCKET_LABELS = {
    no_service: 'No service',
    disruption: 'Service disruptions',
    station_issue: 'Station issues',
  };

  const map = L.map('map', { zoomControl: false }).setView(CENTER, 12);

  // --- title + zoom controls (topleft, stacked: title on top, zoom below) ---
  const title = L.control({ position: 'topleft' });
  title.onAdd = function () {
    const div = L.DomUtil.create('div', 'title-card');
    div.innerHTML =
      '<h1>Service interruptions at a glance</h1>' +
      '<a class="title-link" href="https://github.com/brstuckey/MTA-Service-Map" ' +
      'target="_blank" rel="noopener">github.com/brstuckey/MTA-Service-Map</a>';
    return div;
  };
  title.addTo(map);
  L.control.zoom({ position: 'topleft' }).addTo(map);

  // OpenStreetMap tiles — free, no API key required. The default "muted"
  // variant applies a CSS filter (greyish, slightly brighter) so the colored
  // subway lines read clearly against the background.
  // (Browsers send a proper User-Agent automatically, which the OSM tile
  //  usage policy requires; plain curl without one gets placeholder tiles.)
  const OSM_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
  const OSM_ATTR = '&copy; OpenStreetMap contributors';
  const muted = L.tileLayer(OSM_URL, {
    maxZoom: 19,
    attribution: OSM_ATTR,
    className: 'tiles-muted',
  });
  const osm = L.tileLayer(OSM_URL, {
    maxZoom: 19,
    attribution: OSM_ATTR,
  });
  muted.addTo(map);

  // NOTE: CARTO basemaps (basemaps.cartocdn.com) now require an API key —
  // without one they serve an "API KEY REQUIRED" placeholder tile. To
  // re-enable a CARTO style once you have a key:
  // const carto = L.tileLayer(
  //   'https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png',
  //   { subdomains: 'abcd', maxZoom: 20,
  //     attribution: '&copy; OpenStreetMap contributors &copy; CARTO' });

  const patternLayers = {}; // pattern name -> L.LayerGroup
  let stationsLayer = null;

  function setPatternStyle(pattern, style) {
    const grp = patternLayers[pattern];
    if (!grp) return;
    grp.eachLayer((l) => l.setStyle && l.setStyle(style));
  }

  function highlight(patterns) {
    const wanted = [].concat(patterns);
    Object.keys(patternLayers).forEach((p) => {
      setPatternStyle(p, wanted.includes(p) ? HIGHLIGHT_STYLE : DIM_STYLE);
    });
    const groups = wanted.map((p) => patternLayers[p]).filter(Boolean);
    if (groups.length) {
      const fg = L.featureGroup(groups);
      map.fitBounds(fg.getBounds().pad(0.15));
    }
  }

  function clear() {
    Object.keys(patternLayers).forEach((p) => setPatternStyle(p, DEFAULT_STYLE));
    map.setView(CENTER, 12);
  }

  // --- route code (MTA feed) -> our service patterns ---
  // Feed route codes are mostly identical to map symbols, with a few
  // internal exceptions handled here.
  function patternsWith(...routes) {
    return Object.keys(patternLayers).filter((p) => {
      const pr = p.split('-');
      return routes.some((r) => pr.includes(r));
    });
  }

  function patternsForRoute(r) {
    if (r === 'GS') return ['S']; // 42 St Shuttle (feed code GS)
    if (r === '6X') return patternsWith('6'); // 6 express runs on the 6 corridor
    if (r === '7X') return patternsWith('7');
    if (r === 'W') return patternsWith('N', 'Q', 'R'); // Broadway corridor
    return patternsWith(r);
  }

  // route code -> family color (for line bullets in the alerts panel)
  const routeColor = {};
  LINE_FAMILIES.forEach((fam) => {
    fam.patterns.forEach((p) => {
      p.split('-').forEach((r) => {
        if (!routeColor[r]) routeColor[r] = fam.color;
      });
    });
  });
  routeColor['GS'] = routeColor['S'] || '#808183';
  routeColor['SI'] = routeColor['SI'] || '#0039A6';
  routeColor['6X'] = routeColor['6'] || '#00933C';
  routeColor['7X'] = routeColor['7'] || '#B933AD';
  routeColor['W'] = routeColor['N'] || '#FCCC0A';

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

  const alertGroups = {
    disruption: L.layerGroup(),
    no_service: L.layerGroup(),
    station_issue: L.layerGroup(),
  };
  let alertsData = null;
  let alertMarkerGroups = {}; // alert id -> [markers]
  let layersSyncWired = false;
  const bucketByLabel = {};
  Object.keys(BUCKET_LABELS).forEach((b) => {
    bucketByLabel[BUCKET_LABELS[b]] = b;
  });

  // --- user preferences, persisted in a cookie so a reload restores the
  // same view: selected line families, alert categories, basemap, stations
  // layer, and map center + zoom ---
  const PREFS_MAX_AGE = 60 * 60 * 24 * 365; // 1 year
  const familyState = {};
  LINE_FAMILIES.forEach((f) => {
    familyState[f.id] = 1;
  });
  let currentBase = 'm'; // 'm' = muted, 's' = standard

  function loadPrefs() {
    try {
      const m = document.cookie.match(/(?:^|;\s*)mtamap=([^;]*)/);
      if (!m) return null;
      const p = JSON.parse(decodeURIComponent(m[1]));
      return p && typeof p === 'object' ? p : null;
    } catch (e) {
      return null;
    }
  }

  function savePrefs() {
    try {
      const c = map.getCenter();
      const prefs = {
        c: [Math.round(c.lat * 1e5) / 1e5, Math.round(c.lng * 1e5) / 1e5],
        z: map.getZoom(),
        b: currentBase,
        s: stationsLayer && map.hasLayer(stationsLayer) ? 1 : 0,
        l: familyState,
        a: {
          no_service: map.hasLayer(alertGroups.no_service) ? 1 : 0,
          disruption: map.hasLayer(alertGroups.disruption) ? 1 : 0,
          station_issue: map.hasLayer(alertGroups.station_issue) ? 1 : 0,
        },
        p: (function () {
          const el = document.getElementById('alerts-panel');
          return el && el.classList.contains('ap-collapsed') ? 1 : 0;
        })(),
        sc: (function () {
          const m = {};
          Object.keys(BUCKET_LABELS).forEach((b) => {
            const sec = document.querySelector(
              '.ap-sec[data-bucket="' + b + '"]'
            );
            m[b] = sec && sec.classList.contains('ap-collapsed') ? 1 : 0;
          });
          return m;
        })(),
      };
      document.cookie =
        'mtamap=' + encodeURIComponent(JSON.stringify(prefs)) +
        '; max-age=' + PREFS_MAX_AGE + '; path=/; SameSite=Lax';
    } catch (e) {
      /* cookies are best-effort */
    }
  }

  function setFamilyOn(fam, on) {
    familyState[fam.id] = on ? 1 : 0;
    fam.patterns.forEach((p) => {
      const g = patternLayers[p];
      if (!g) return;
      if (on && !map.hasLayer(g)) g.addTo(map);
      if (!on && map.hasLayer(g)) map.removeLayer(g);
    });
  }

  // Re-apply collapsed states (panel + per-section) from the prefs cookie.
  // Safe to call whenever the panel DOM changes (initial load, refresh).
  function applyCollapsedState() {
    const cp = loadPrefs();
    if (!cp) return;
    const panelEl = document.getElementById('alerts-panel');
    if (!panelEl) return;
    if (cp.p === 1) {
      const t = panelEl.querySelector('.ap-toggle');
      if (t) {
        // only collapse when there is a toggle to re-expand it
        panelEl.classList.add('ap-collapsed');
        t.textContent = '+';
      }
    }
    Object.keys(BUCKET_LABELS).forEach((b) => {
      if (cp.sc && cp.sc[b] === 1) {
        const sec = panelEl.querySelector('.ap-sec[data-bucket="' + b + '"]');
        if (sec) {
          sec.classList.add('ap-collapsed');
          const caret = sec.querySelector('.ap-sec-caret');
          if (caret) caret.textContent = '▸';
        }
      }
    });
  }

  // Fit the full MTA system (all route geometry) into the viewable area.
  function fitMtaSystem() {
    let b = null;
    try {
      const groups = Object.keys(patternLayers).map((p) => patternLayers[p]);
      b = groups.length ? L.featureGroup(groups).getBounds() : null;
    } catch (e) {
      b = null;
    }
    if (b && b.isValid()) {
      map.fitBounds(b.pad(0.03));
    } else {
      map.setView(CENTER, 12);
    }
  }

  // Initial view precedence:
  //   1. a position saved in the prefs cookie (the user's default),
  //   2. otherwise the browser's geolocation (HTTPS/localhost only — on
  //      plain HTTP the browser denies it and we fall through),
  //   3. otherwise the full MTA system filling the viewable area.
  function initialView() {
    const prefs = loadPrefs();
    if (prefs && prefs.c && prefs.c.length === 2 && typeof prefs.z === 'number') {
      map.setView([prefs.c[0], prefs.c[1]], prefs.z);
      return;
    }
    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          map.setView([pos.coords.latitude, pos.coords.longitude], 14);
        },
        () => {
          fitMtaSystem(); // denied / unavailable / timeout
        },
        { timeout: 8000, enableHighAccuracy: false, maximumAge: 600000 }
      );
    } else {
      fitMtaSystem();
    }
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
    }[c]));
  }

  function lineBullets(routes) {
    return (routes || [])
      .map(
        (r) =>
          '<span class="ap-line" style="background:' +
          (routeColor[r] || '#777') +
          '">' +
          esc(r) +
          '</span>'
      )
      .join('');
  }

  function alertBounds(a) {
    const pts = [];
    (a.stations || []).forEach((s) => pts.push([s.lat, s.lon]));
    // Point-specific (station) or clipped-section alerts zoom to their
    // stations; full-line fallbacks zoom to the whole pattern.
    if (!a._pointOnly && !a._clipped) {
      const groups = (a._patterns || []).map((p) => patternLayers[p]).filter(Boolean);
      if (groups.length) {
        const b = L.featureGroup(groups).getBounds();
        if (b.isValid()) {
          pts.push([b.getSouth(), b.getWest()]);
          pts.push([b.getNorth(), b.getEast()]);
        }
      }
    }
    if (!pts.length) return null;
    return L.latLngBounds(pts);
  }

  function drawAlerts() {
    Object.values(alertGroups).forEach((g) => g.clearLayers());
    alertMarkerGroups = {};
    if (!alertsData || !alertsData.alerts) return;

    // pass 1: resolve the affected service patterns for each alert
    alertsData.alerts.forEach((a) => {
      const pats = new Set();
      if (!a.system_wide) {
        (a.routes || []).forEach((r) =>
          patternsForRoute(r).forEach((p) => pats.add(p))
        );
      }
      a._patterns = Array.from(pats);
      a._pointOnly = a.bucket === 'station_issue';
    });

    // pass 2: draw dashed overlays CLIPPED to the section around the
    // affected stations; fall back to the full pattern geometry when a
    // station doesn't land on any resolved pattern
    ['disruption', 'no_service'].forEach((bucket) => {
      const clips = {};         // pattern -> {rings, summaries}
      const fullSummaries = {}; // pattern -> summaries needing full geometry
      alertsData.alerts.forEach((a) => {
        if (a.bucket !== bucket) return;
        const stations = a.stations || [];
        let anyClipped = false;
        a._patterns.forEach((p) => {
          const layers = [];
          patternLayers[p].eachLayer((l) => layers.push(l));
          const rings = stations.length ? clipPattern(layers, stations) : null;
          if (rings) {
            anyClipped = true;
            const c = (clips[p] = clips[p] || { rings: [], summaries: [] });
            rings.forEach((r) => c.rings.push(r));
            c.summaries.push(a.summary);
          }
        });
        a._clipped = anyClipped;
        if (!anyClipped) {
          a._patterns.forEach((p) => {
            (fullSummaries[p] = fullSummaries[p] || []).push(a.summary);
          });
        }
      });
      const style = Object.assign({}, ALERT_STYLES[bucket]);
      Object.keys(clips).forEach((key) => {
        const c = clips[key];
        const tip = esc(c.summaries.slice(0, 3).join(' • '));
        c.rings.forEach((ring) => {
          const o = L.polyline(ring, style);
          o.bindTooltip(tip, { sticky: true });
          alertGroups[bucket].addLayer(o);
        });
      });
      Object.keys(fullSummaries).forEach((p) => {
        const tip = esc(fullSummaries[p].slice(0, 3).join(' • '));
        patternLayers[p].eachLayer((l) => {
          const o = L.geoJSON(l.feature, { style: style });
          o.bindTooltip(tip, { sticky: true });
          alertGroups[bucket].addLayer(o);
        });
      });
    });

    // pass 3: station markers (X for no-service, ! for station issues),
    // deduplicated by stop so overlapping alerts don't stack markers
    const seenMarkers = {};
    alertsData.alerts.forEach((a) => {
      const markers = [];
      (a.stations || []).forEach((s) => {
        const key = a.bucket + ':' + s.stop_id;
        if (seenMarkers[key]) {
          markers.push(seenMarkers[key]);
          return;
        }
        let m = null;
        if (a.bucket === 'no_service') {
          m = L.marker([s.lat, s.lon], {
            icon: L.divIcon({ className: 'x-mark', html: '✕', iconSize: [22, 22] }),
          });
        } else if (a.bucket === 'station_issue') {
          m = L.marker([s.lat, s.lon], {
            icon: L.divIcon({ className: 'warn-mark', html: '!', iconSize: [22, 22] }),
          });
        }
        if (m) {
          m.bindPopup(
            '<b>' + esc(s.name) + '</b><br>' +
            'Lines: ' + esc((s.routes || []).join(', ') || (a.routes || []).join(', ')) +
            '<br>' + esc(a.summary)
          );
          alertGroups[a.bucket].addLayer(m);
          seenMarkers[key] = m;
        }
        if (m) markers.push(m);
      });
      if (markers.length) alertMarkerGroups[a.id] = markers;
    });
  }

  function buildPanel() {
    const panel = document.getElementById('alerts-panel');
    if (!panel) return;
    if (!alertsData) {
      panel.innerHTML =
        '<div class="ap-head"><span class="ap-title">Service alerts</span></div>' +
        '<div class="ap-body"><div class="ap-empty">Alerts unavailable — ' +
        'is server.py running?</div></div>';
      applyCollapsedState();
      return;
    }
    const alerts = alertsData.alerts || [];
    const hiddenCount = alertsData.hidden_weekend_holiday || 0;
    const hiddenFuture = alertsData.hidden_not_current || 0;
    const hiddenParts = [];
    if (hiddenCount) hiddenParts.push(hiddenCount + ' weekend/holiday');
    if (hiddenFuture) hiddenParts.push(hiddenFuture + ' not active right now');
    const hiddenNote = hiddenParts.length
      ? '<div class="ap-hidden-note">' + hiddenParts.join(' + ') +
        ' changes hidden</div>'
      : '';
    if (!alerts.length) {
      panel.innerHTML =
        '<div class="ap-head"><span class="ap-title">Service alerts</span>' +
        '<span class="ap-count">0</span><button class="ap-toggle" title="collapse">–</button></div>' +
        '<div class="ap-body"><div class="ap-empty">No active service alerts.</div>' +
        hiddenNote + '</div>';
      applyCollapsedState();
      return;
    }

    const order = ['no_service', 'disruption', 'station_issue'];
    let html =
      '<div class="ap-head"><span class="ap-title">Service alerts</span>' +
      '<span class="ap-count">' + alerts.length + '</span>' +
      '<button class="ap-toggle" title="collapse">–</button></div><div class="ap-body">';
    order.forEach((bucket) => {
      const list = alerts.filter((a) => a.bucket === bucket);
      if (!list.length) return;
      html +=
        '<div class="ap-sec" data-bucket="' + bucket + '">' +
        '<div class="ap-sec-head" data-bucket="' + bucket + '">' +
        '<input type="checkbox" class="ap-sec-toggle" ' +
        'title="show/hide this layer on the map"> ' +
        '<span class="ap-sec-caret">▾</span> ' +
        '<span class="ap-sec-label">' + BUCKET_LABELS[bucket] +
        ' (' + list.length + ')</span>' +
        '</div>' +
        '<div class="ap-sec-body">';
      list.forEach((a) => {
        html +=
          '<div class="ap-card" data-id="' + esc(a.id) + '">' +
          '<div class="ap-card-head">' +
          '<span class="ap-badge">' + esc(a.type || 'Alert') + '</span>' +
          lineBullets(a.routes) +
          (a.system_wide ? '<span class="ap-syswide">system-wide</span>' : '') +
          '</div>' +
          (a.period ? '<div class="ap-period">' + esc(a.period) + '</div>' : '') +
          '<div class="ap-summary">' + esc(a.summary) + '</div>' +
          ((a.stations || []).length
            ? '<div class="ap-stations">' +
              esc(a.stations.slice(0, 3).map((s) => s.name).join(', ')) +
              (a.stations.length > 3 ? ' +' + (a.stations.length - 3) + ' more' : '') +
              '</div>'
            : '') +
          '<button class="ap-show">Show on map</button>' +
          '</div>';
      });
      html += '</div></div>';
    });
    html += hiddenNote + '</div>';
    panel.innerHTML = html;

    panel.querySelector('.ap-toggle').addEventListener('click', () => {
      panel.classList.toggle('ap-collapsed');
      panel.querySelector('.ap-toggle').textContent = panel.classList.contains('ap-collapsed') ? '+' : '–';
      savePrefs();
    });
    panel.querySelectorAll('.ap-show').forEach((btn, i) => {
      btn.addEventListener('click', () => {
        const card = btn.closest('.ap-card');
        const a = alerts.find((x) => x.id === card.getAttribute('data-id'));
        const b = a && alertBounds(a);
        if (b) map.fitBounds(b.pad(0.2));
      });
    });

    // collapsible sections + per-section map-layer toggles
    panel.querySelectorAll('.ap-sec').forEach((sec) => {
      const bucket = sec.getAttribute('data-bucket');
      const head = sec.querySelector('.ap-sec-head');
      const caret = sec.querySelector('.ap-sec-caret');
      const cb = sec.querySelector('.ap-sec-toggle');
      head.addEventListener('click', (ev) => {
        if (ev.target === cb) return; // the checkbox toggles the layer
        sec.classList.toggle('ap-collapsed');
        caret.textContent = sec.classList.contains('ap-collapsed') ? '▸' : '▾';
        savePrefs();
      });
      cb.addEventListener('click', (ev) => ev.stopPropagation());
      cb.checked = map.hasLayer(alertGroups[bucket]);
      cb.addEventListener('change', () => {
        if (cb.checked) alertGroups[bucket].addTo(map);
        else map.removeLayer(alertGroups[bucket]);
        savePrefs();
      });
    });
    // keep the checkboxes in sync when toggled from the Layers control
    // (registered once — buildPanel can run again on refreshAlerts)
    if (!layersSyncWired) {
      layersSyncWired = true;
      map.on('overlayadd overlayremove', (ev) => {
        const b = bucketByLabel[ev.name];
        if (!b) return;
        const box = document.querySelector(
          '.ap-sec[data-bucket="' + b + '"] .ap-sec-toggle'
        );
        if (box) box.checked = ev.type === 'overlayadd';
        savePrefs();
      });
    }
    applyCollapsedState();
  }

  function refreshAlerts() {
    return fetch('/api/alerts')
      .then((r) => r.json())
      .then((data) => {
        alertsData = data;
        drawAlerts();
        buildPanel();
        return data;
      })
      .catch(() => {
        alertsData = null;
        buildPanel();
      });
  }

  Promise.all([
    fetch('data/routes.geojson').then((r) => r.json()),
    fetch('data/stops.geojson').then((r) => r.json()),
    fetch('/api/alerts').then((r) => r.json()).catch(() => null),
  ])
    .then(([routes, stops, alerts]) => {
      alertsData = alerts;

      // --- subway lines, grouped by service pattern ---
      routes.features.forEach((f) => {
        const pattern = f.properties.name;
        if (!pattern) return;
        if (!patternLayers[pattern]) patternLayers[pattern] = L.layerGroup();
        const color = PATTERN_COLORS[pattern] || '#555555';
        L.geoJSON(f, {
          style: Object.assign({ color }, DEFAULT_STYLE),
        }).eachLayer((l) => patternLayers[pattern].addLayer(l));
      });

      // --- stations ---
      stationsLayer = L.layerGroup(
        stops.features.map((f) => {
          const lonLat = f.geometry.coordinates;
          const m = L.circleMarker([lonLat[1], lonLat[0]], {
            radius: 4,
            color: '#666666',
            weight: 1.5,
            fillColor: '#ffffff',
            fillOpacity: 1,
          });
          m.bindPopup(
            '<b>' +
              (f.properties.name || 'Station') +
              '</b><br>' +
              (f.properties.line || '')
          );
          return m;
        })
      );

      // --- service alerts ---
      drawAlerts();

      // --- layer control: basemaps + alert categories + stations ---
      // (Line families are toggled from the legend's checkboxes instead.)
      // NOTE: Leaflet's layers control does NOT support nested groups — every
      // overlay must be a real Layer.
      const overlays = {};
      overlays[BUCKET_LABELS.no_service] = alertGroups.no_service;
      overlays[BUCKET_LABELS.disruption] = alertGroups.disruption;
      overlays[BUCKET_LABELS.station_issue] = alertGroups.station_issue;
      overlays['Stations'] = stationsLayer;

      // default: everything on
      Object.values(patternLayers).forEach((g) => g.addTo(map));
      stationsLayer.addTo(map);
      Object.values(alertGroups).forEach((g) => g.addTo(map));

      // --- restore user preferences BEFORE building the controls, so the
      // controls/legend/panel reflect the restored state ---
      const prefs = loadPrefs();
      if (prefs) {
        if (prefs.b === 's') {
          map.removeLayer(muted);
          osm.addTo(map);
          currentBase = 's';
        }
        LINE_FAMILIES.forEach((fam) => {
          setFamilyOn(fam, !prefs.l || prefs.l[fam.id] !== 0);
        });
        Object.keys(alertGroups).forEach((b) => {
          const on = !prefs.a || prefs.a[b] !== 0;
          if (on && !map.hasLayer(alertGroups[b])) alertGroups[b].addTo(map);
          if (!on && map.hasLayer(alertGroups[b])) map.removeLayer(alertGroups[b]);
        });
        if (prefs.s === 0 && map.hasLayer(stationsLayer)) {
          map.removeLayer(stationsLayer);
        }
        // the view itself is applied by initialView() below
        // (cookie position > geolocation > full-system fit)
      }

      L.control.layers(
        { Muted: muted, Standard: osm },
        overlays,
        { collapsed: true }
      ).addTo(map);

      // --- persist preferences on change ---
      map.on('moveend zoomend', savePrefs);
      map.on('baselayerchange', (ev) => {
        currentBase = ev.layer === osm ? 's' : 'm';
        savePrefs();
      });

      // --- initial view: cookie position > geolocation > system fit ---
      initialView();

      // --- legend (line families are toggleable here) ---
      const legend = L.control({ position: 'bottomleft' });
      legend.onAdd = function () {
        const div = L.DomUtil.create('div', 'legend');
        let rows = '<div class="legend-title">MTA Subway</div>';
        LINE_FAMILIES.forEach((f) => {
          rows +=
            '<label class="legend-row">' +
            '<input type="checkbox" class="legend-line" data-family="' +
            f.id + '"' + (familyState[f.id] ? ' checked' : '') + '>' +
            '<span class="swatch" style="background:' + f.color + '"></span>' +
            f.label +
            '</label>';
        });
        rows +=
          '<div class="legend-title" style="margin-top:6px">Service alerts</div>' +
          '<div class="legend-row"><span class="swatch" style="background:' +
          ALERT_STYLES.disruption.color +
          ';height:0;border-top:3px dashed ' + ALERT_STYLES.disruption.color +
          '"></span>Disruption</div>' +
          '<div class="legend-row"><span class="swatch" style="background:' +
          ALERT_STYLES.no_service.color +
          ';height:0;border-top:3px dashed ' + ALERT_STYLES.no_service.color +
          '"></span>No service / skipped stops</div>';
        div.innerHTML = rows;
        div.querySelectorAll('.legend-line').forEach((cb) => {
          cb.addEventListener('change', () => {
            const fam = LINE_FAMILIES.find(
              (f) => f.id === cb.getAttribute('data-family')
            );
            if (fam) {
              setFamilyOn(fam, cb.checked);
              savePrefs();
            }
          });
        });
        return div;
      };
      legend.addTo(map);

      buildPanel();

      // expose API for later edits
      window.mtaMap = {
        map,
        layers: patternLayers,
        stations: stationsLayer,
        alerts: alertsData,
        highlight,
        clear,
        refreshAlerts,
      };
    })
    .catch((err) => {
      console.error('Failed to load subway data:', err);
      document.getElementById('map').insertAdjacentHTML(
        'afterend',
        '<div class="load-error">Failed to load subway data: ' + err.message + '</div>'
      );
    });
})();