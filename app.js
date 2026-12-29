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

  const map = L.map('map').setView(CENTER, 12);

  // OpenStreetMap standard tiles — free, no API key required.
  // (Browsers send a proper User-Agent automatically, which the OSM tile
  //  usage policy requires; plain curl without one gets placeholder tiles.)
  const osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap contributors',
  });
  osm.addTo(map);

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

  const alertGroups = {
    disruption: L.layerGroup(),
    no_service: L.layerGroup(),
    station_issue: L.layerGroup(),
  };
  let alertsData = null;
  let alertMarkerGroups = {}; // alert id -> [markers]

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
    const groups = (a._patterns || []).map((p) => patternLayers[p]).filter(Boolean);
    if (groups.length) {
      const b = L.featureGroup(groups).getBounds();
      if (b.isValid()) {
        pts.push([b.getSouth(), b.getWest()]);
        pts.push([b.getNorth(), b.getEast()]);
      }
    }
    if (!pts.length) return null;
    return L.latLngBounds(pts);
  }

  function drawAlerts() {
    Object.values(alertGroups).forEach((g) => g.clearLayers());
    alertMarkerGroups = {};
    if (!alertsData || !alertsData.alerts) return;

    const drawn = { disruption: new Set(), no_service: new Set() };
    const summaries = { disruption: {}, no_service: {} };

    // pass 1: resolve patterns + collect per-pattern summaries
    alertsData.alerts.forEach((a) => {
      const pats = new Set();
      if (!a.system_wide) {
        (a.routes || []).forEach((r) =>
          patternsForRoute(r).forEach((p) => pats.add(p))
        );
      }
      a._patterns = Array.from(pats);
      ['disruption', 'no_service'].forEach((bucket) => {
        if (a.bucket !== bucket) return;
        a._patterns.forEach((p) => {
          drawn[bucket].add(p);
          (summaries[bucket][p] = summaries[bucket][p] || []).push(a.summary);
        });
      });
    });

    // pass 2: draw one dashed overlay per (bucket, pattern), with all its
    // summaries in the tooltip
    ['disruption', 'no_service'].forEach((bucket) => {
      Object.keys(summaries[bucket]).forEach((p) => {
        const style = Object.assign({}, ALERT_STYLES[bucket]);
        const tip = summaries[bucket][p].slice(0, 3).join(' • ');
        patternLayers[p].eachLayer((l) => {
          const o = L.geoJSON(l.feature, { style: style });
          o.bindTooltip(esc(tip), { sticky: true });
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
        '<div class="ap-sec-head" data-bucket="' + bucket + '">' +
        BUCKET_LABELS[bucket] + ' (' + list.length + ')</div>';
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
    });
    html += hiddenNote + '</div>';
    panel.innerHTML = html;

    panel.querySelector('.ap-toggle').addEventListener('click', () => {
      panel.classList.toggle('ap-collapsed');
      panel.querySelector('.ap-toggle').textContent = panel.classList.contains('ap-collapsed') ? '+' : '–';
    });
    panel.querySelectorAll('.ap-show').forEach((btn, i) => {
      btn.addEventListener('click', () => {
        const card = btn.closest('.ap-card');
        const a = alerts.find((x) => x.id === card.getAttribute('data-id'));
        const b = a && alertBounds(a);
        if (b) map.fitBounds(b.pad(0.2));
      });
    });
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

      // --- layer control: basemaps + service patterns + alerts + stations ---
      // NOTE: Leaflet's layers control does NOT support nested groups — every
      // overlay must be a real Layer (the control reads layer.options.minZoom
      // and similar, and throws on plain objects). Entries are ordered by
      // family; patterns not listed in lines.js are appended at the end so
      // new data always shows up in the control.
      const overlays = {};
      LINE_FAMILIES.forEach((fam) => {
        fam.patterns.forEach((p) => {
          if (patternLayers[p]) overlays[p] = patternLayers[p];
        });
      });
      const covered = new Set(LINE_FAMILIES.flatMap((f) => f.patterns));
      Object.keys(patternLayers).forEach((p) => {
        if (!covered.has(p)) overlays[p] = patternLayers[p];
      });
      overlays[BUCKET_LABELS.no_service] = alertGroups.no_service;
      overlays[BUCKET_LABELS.disruption] = alertGroups.disruption;
      overlays[BUCKET_LABELS.station_issue] = alertGroups.station_issue;
      overlays['Stations'] = stationsLayer;

      // default: everything on
      Object.values(patternLayers).forEach((g) => g.addTo(map));
      stationsLayer.addTo(map);
      Object.values(alertGroups).forEach((g) => g.addTo(map));

      L.control.layers(
        { OpenStreetMap: osm },
        overlays,
        { collapsed: true }
      ).addTo(map);

      // --- legend ---
      const legend = L.control({ position: 'bottomleft' });
      legend.onAdd = function () {
        const div = L.DomUtil.create('div', 'legend');
        div.innerHTML =
          '<div class="legend-title">MTA Subway</div>' +
          LINE_FAMILIES.map(
            (f) =>
              '<div class="legend-row"><span class="swatch" style="background:' +
              f.color +
              '"></span>' +
              f.label +
              '</div>'
          ).join('') +
          '<div class="legend-title" style="margin-top:6px">Service alerts</div>' +
          '<div class="legend-row"><span class="swatch" style="background:' +
          ALERT_STYLES.disruption.color +
          ';height:0;border-top:3px dashed ' + ALERT_STYLES.disruption.color +
          '"></span>Disruption</div>' +
          '<div class="legend-row"><span class="swatch" style="background:' +
          ALERT_STYLES.no_service.color +
          ';height:0;border-top:3px dashed ' + ALERT_STYLES.no_service.color +
          '"></span>No service / skipped stops</div>';
        return div;
      };
      legend.addTo(map);

      // --- title card ---
      const title = L.control({ position: 'topleft' });
      title.onAdd = function () {
        const div = L.DomUtil.create('div', 'title-card');
        div.innerHTML = '<h1>MTA Service Map</h1><p>New York City Subway</p>';
        return div;
      };
      title.addTo(map);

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