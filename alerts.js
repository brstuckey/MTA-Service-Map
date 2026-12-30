/* MTA Service Map — service alerts.
 *
 * Draws alert overlays clipped to the affected track sections (see
 * clip.js), the collapsible alerts panel, and the per-category toggles.
 *
 * Depends on: lines.js, clip.js, prefs.js. References `map`,
 * `patternLayers`, `patternsForRoute`, `routeColor` (app.js) and `CENTER`
 * at call time.
 */
'use strict';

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