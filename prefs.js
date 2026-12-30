/* MTA Service Map — user preferences.
 *
 * Persists the user's view in a first-party cookie (`mtamap`): selected
 * line families, alert categories, basemap, stations layer, map position +
 * zoom, and collapsed panel/section states.
 *
 * Depends on: lines.js (load time), clip.js. References `map`,
 * `patternLayers`, `stationsLayer`, `alertGroups`, `BUCKET_LABELS`, and
 * `CENTER` (defined in app.js / alerts.js) at call time.
 */
'use strict';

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