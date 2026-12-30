const fs = require('fs');
const path = require('path');
const dir = __dirname;

const permissive = () => new Proxy(function () {}, {
  get(t, p) {
    if (p === Symbol.toPrimitive) return () => '';
    if (p === 'length') return 0;
    if (p === Symbol.iterator) return undefined;
    return permissive();
  },
  set() { return true; },
  apply() { return permissive(); },
  construct() { return permissive(); },
  has() { return true; },
});
global.window = global;
global.navigator = { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) headless-test' };
global.document = {
  documentElement: { style: permissive() },
  createElement: () => permissive(),
  createElementNS: () => permissive(),
  addEventListener: () => {},
  body: permissive(),
};
global.self = global;
global.screen = permissive();
global.innerWidth = 1280;
global.innerHeight = 800;
global.devicePixelRatio = 1;

let L;
try {
  L = require(path.join(dir, 'leaflet-src.js'));
} catch (e) {
  console.log('LOAD ERROR:', e.name + ':', e.message);
  console.log('STACK HEAD:', (e.stack || '').split('\n').slice(0, 3).join(' | ').slice(0, 300));
  process.exit(2);
}
console.log('Leaflet loaded, version:', L.version);

// --- replicate app.js overlay construction (no map needed) ---
// lines.js uses top-level const; in a browser these are shared globals across
// classic scripts. In Node, pull them out explicitly:
const { LINE_FAMILIES, PATTERN_COLORS } = new Function(
  fs.readFileSync(path.join(dir, '..', 'lines.js'), 'utf8') +
  '\nreturn { LINE_FAMILIES, PATTERN_COLORS };'
)();
const routes = JSON.parse(fs.readFileSync(path.join(dir, '..', 'data/routes.geojson'), 'utf8'));
const stops = JSON.parse(fs.readFileSync(path.join(dir, '..', 'data/stops.geojson'), 'utf8'));

const DEFAULT_STYLE = { weight: 3.5, opacity: 0.9 };
const patternLayers = {};
routes.features.forEach((f) => {
  const pattern = f.properties.name;
  if (!pattern) return;
  if (!patternLayers[pattern]) patternLayers[pattern] = L.layerGroup();
  const color = PATTERN_COLORS[pattern] || '#555555';
  L.geoJSON(f, { style: Object.assign({ color }, DEFAULT_STYLE) })
    .eachLayer((l) => patternLayers[pattern].addLayer(l));
});
const overlays = {};
LINE_FAMILIES.forEach((fam) => {
  fam.patterns.forEach((p) => { if (patternLayers[p]) overlays[p] = patternLayers[p]; });
});
const covered = new Set(LINE_FAMILIES.flatMap((f) => f.patterns));
Object.keys(patternLayers).forEach((p) => { if (!covered.has(p)) overlays[p] = patternLayers[p]; });
const stationsLayer = L.layerGroup(stops.features.map((f) =>
  L.circleMarker([f.geometry.coordinates[1], f.geometry.coordinates[0]], { radius: 4 })));
overlays['Stations'] = stationsLayer;

// --- assertions: what the layers control requires of every entry ---
const bad = [];
for (const [name, layer] of Object.entries(overlays)) {
  if (!(layer instanceof L.Layer) || !layer.options || typeof layer.on !== 'function') bad.push(name);
}
const patterns = Object.keys(patternLayers);
const missingFromControl = patterns.filter((p) => !(p in overlays));
console.log('pattern layers built:', patterns.length);
console.log('overlay entries:', Object.keys(overlays).length);
console.log('bad entries (would crash control):', bad.length ? bad : 'NONE');
console.log('patterns missing from control:', missingFromControl.length ? missingFromControl : 'NONE');
console.log(bad.length === 0 && missingFromControl.length === 0 ? 'SMOKE TEST PASSED' : 'SMOKE TEST FAILED');
