/* MTA Service Map — Leaflet app.
 *
 * Public API for later edits (usable from the browser console):
 *   mtaMap.highlight(['4-5-6'])   // emphasize patterns, dim the rest, zoom to fit
 *   mtaMap.highlight(['E','A-C']) // accepts an array or a single pattern
 *   mtaMap.clear()                // restore default styling and view
 *   mtaMap.layers                 // map of pattern name -> Leaflet layer group
 */
(function () {
  'use strict';

  const DEFAULT_STYLE = { weight: 3.5, opacity: 0.9 };
  const HIGHLIGHT_STYLE = { weight: 6, opacity: 1 };
  const DIM_STYLE = { weight: 3, opacity: 0.12 };
  const CENTER = [40.7359, -73.9911];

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

  Promise.all([
    fetch('data/routes.geojson').then((r) => r.json()),
    fetch('data/stops.geojson').then((r) => r.json()),
  ])
    .then(([routes, stops]) => {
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

      // --- layer control: basemaps + service patterns + stations ---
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
      overlays['Stations'] = stationsLayer;

      // default: everything on
      Object.values(patternLayers).forEach((g) => g.addTo(map));
      stationsLayer.addTo(map);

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
          ).join('');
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

      // expose API for later edits
      window.mtaMap = { map, layers: patternLayers, stations: stationsLayer, highlight, clear };
    })
    .catch((err) => {
      console.error('Failed to load subway data:', err);
      document.getElementById('map').insertAdjacentHTML(
        'afterend',
        '<div class="load-error">Failed to load subway data: ' + err.message + '</div>'
      );
    });
})();