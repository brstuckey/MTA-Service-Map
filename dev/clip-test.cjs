// Test the PRODUCTION clip code: extract the marked block from clip.js and
// run it against the live alerts payload + real route geometry.
const fs = require('fs');
const path = require('path');
const dir = __dirname;

const appSrc = fs.readFileSync(path.join(dir, '..', 'clip.js'), 'utf8');
const m = appSrc.match(/\/\/ === CLIP-HELPERS-BEGIN ===([\s\S]*?)\/\/ === CLIP-HELPERS-END ===/);
if (!m) { console.log('MARKERS NOT FOUND'); process.exit(1); }
const helpers = new Function(m[1] + '\nreturn { clipPattern, HIT_RADIUS_DEG };')();
const { clipPattern } = helpers;

const routes = JSON.parse(fs.readFileSync(path.join(dir, '..', 'data/routes.geojson'), 'utf8'));
const alerts = JSON.parse(fs.readFileSync(path.join(dir, 'fixtures/live-alerts.json'), 'utf8')).alerts;

// build patternLayers-like structures: pattern -> [{feature}]
const byPattern = {};
routes.features.forEach((f) => {
  const p = f.properties.name;
  if (!p) return;
  (byPattern[p] = byPattern[p] || []).push({ feature: f });
});

function patternsFor(route) {
  if (route === 'GS') return ['S'];
  if (route === '6X') return Object.keys(byPattern).filter((p) => p.split('-').includes('6'));
  if (route === '7X') return Object.keys(byPattern).filter((p) => p.split('-').includes('7'));
  if (route === 'W') return Object.keys(byPattern).filter((p) => ['N','Q','R'].some((r) => p.split('-').includes(r)));
  return Object.keys(byPattern).filter((p) => p.split('-').includes(route));
}

alerts.filter((a) => a.stations && a.stations.length).forEach((a) => {
  const pats = new Set();
  (a.routes || []).forEach((r) => patternsFor(r).forEach((p) => pats.add(p)));
  console.log(`\n[${(a.routes||[]).join(',')}] ${a.summary.slice(0, 55)}`);
  console.log(`   stations: ${a.stations.map((s) => s.name).join(', ')}`);
  let anyClipped = false;
  pats.forEach((p) => {
    const layers = byPattern[p] || [];
    const rings = clipPattern(layers, a.stations);
    if (rings) {
      anyClipped = true;
      rings.forEach((ring) => {
        const lats = ring.map((c) => c[0]), lngs = ring.map((c) => c[1]);
        const spanKm = Math.max(Math.max(...lats) - Math.min(...lats),
                                Math.max(...lngs) - Math.min(...lngs)) * 111;
        const mid = ring[Math.floor(ring.length / 2)];
        console.log(`   CLIP pattern=${p}: ${ring.length} pts, ~${spanKm.toFixed(2)} km, mid=(${mid[0].toFixed(4)}, ${mid[1].toFixed(4)})`);
      });
    }
  });
  if (!anyClipped) console.log('   FULL fallback (no station on geometry)');
});
