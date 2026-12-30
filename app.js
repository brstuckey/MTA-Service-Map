/* MTA Service Map — Leaflet app (main).
 *
 * Map setup: tiles, title, legend with line-family checkboxes, layer
 * control, preference restoration, and the initial view. Loads last,
 * after lines.js, clip.js, prefs.js, alerts.js.
 *
 * Public API for later edits (usable from the browser console):
 *   mtaMap.highlight(['4-5-6'])   // emphasize patterns, dim the rest, zoom to fit
 *   mtaMap.highlight(['E','A-C']) // accepts an array or a single pattern
 *   mtaMap.clear()                // restore default styling and view
 *   mtaMap.layers                 // map of pattern name -> Leaflet layer group
 *   mtaMap.alerts                 // latest /api/alerts payload
 *   mtaMap.refreshAlerts()        // re-fetch service alerts and redraw
 */
'use strict';

const DEFAULT_STYLE = { weight: 3.5, opacity: 0.9 };
const HIGHLIGHT_STYLE = { weight: 6, opacity: 1 };
const DIM_STYLE = { weight: 3, opacity: 0.12 };
const CENTER = [40.7359, -73.9911];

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

    // --- persist preferences on change ---
    map.on('moveend zoomend', savePrefs);

    // --- initial view: cookie position > geolocation > system fit ---
    initialView();

    // --- legend: line families + basemap + stations + alert categories ---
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

      // basemap (exclusive) + stations
      rows +=
        '<div class="legend-title" style="margin-top:6px">Basemap</div>' +
        '<label class="legend-row"><input type="radio" name="legend-basemap" value="m"' +
        (currentBase === 'm' ? ' checked' : '') + '> Muted</label>' +
        '<label class="legend-row"><input type="radio" name="legend-basemap" value="s"' +
        (currentBase === 's' ? ' checked' : '') + '> Standard</label>' +
        '<label class="legend-row"><input type="checkbox" class="legend-stations"' +
        (map.hasLayer(stationsLayer) ? ' checked' : '') + '> Stations</label>';

      // alert categories — toggles + swatches (synced with the panel)
      rows += '<div class="legend-title" style="margin-top:6px">Service alerts</div>';
      const alertRows = [
        { b: 'disruption', label: 'Disruption', color: ALERT_STYLES.disruption.color },
        { b: 'no_service', label: 'No service / skipped stops', color: ALERT_STYLES.no_service.color },
        { b: 'station_issue', label: 'Station issues', color: '#FF8F00', round: true },
      ];
      alertRows.forEach((r) => {
        const sw = r.round
          ? '<span class="swatch" style="background:' + r.color +
            ';border-radius:50%;width:10px;height:10px"></span>'
          : '<span class="swatch" style="background:' + r.color +
            ';height:0;border-top:3px dashed ' + r.color + '"></span>';
        rows +=
          '<label class="legend-row">' +
          '<input type="checkbox" class="legend-alert" data-bucket="' + r.b + '"' +
          (map.hasLayer(alertGroups[r.b]) ? ' checked' : '') + '>' +
          sw + r.label + '</label>';
      });

      div.innerHTML = rows;

      // line families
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
      // basemap (radios are exclusive)
      div.querySelectorAll('input[name="legend-basemap"]').forEach((radio) => {
        radio.addEventListener('change', () => {
          if (!radio.checked) return;
          if (radio.value === 's') {
            map.removeLayer(muted);
            osm.addTo(map);
            currentBase = 's';
          } else {
            map.removeLayer(osm);
            muted.addTo(map);
            currentBase = 'm';
          }
          savePrefs();
        });
      });
      // stations
      const stCb = div.querySelector('.legend-stations');
      stCb.addEventListener('change', () => {
        if (stCb.checked) stationsLayer.addTo(map);
        else map.removeLayer(stationsLayer);
        savePrefs();
      });
      // alert categories (setAlertBucketOn syncs the panel checkboxes too)
      div.querySelectorAll('.legend-alert').forEach((cb) => {
        cb.addEventListener('change', () => {
          setAlertBucketOn(cb.getAttribute('data-bucket'), cb.checked);
          savePrefs();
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