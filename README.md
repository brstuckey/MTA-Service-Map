# MTA Service Map

Web map of the New York City Subway, served from the `mta-service-map` VM.

## Files

| File | Purpose |
|---|---|
| `index.html` | Page shell (Leaflet from unpkg CDN) |
| `lines.js` | **Line families, colors, service patterns — edit this to add/rename layers** |
| `app.js` | Map logic: draws lines + stations, layer control, legend |
| `data/routes.geojson` | Subway line geometry (739 segments, grouped by service pattern via the `name` property) |
| `data/stops.geojson` | 494 station points (`name`, `line` properties) |
| `subway-layer-styles.js` | Reference: original MapboxGL styles (not used at runtime) |

## Browser console API

```js
mtaMap.highlight(['4-5-6'])   // emphasize patterns, dim the rest, zoom to fit
mtaMap.highlight(['E', 'A-C'])
mtaMap.clear()                // restore default styling and view
mtaMap.layers                 // pattern name -> Leaflet layer group
```

## Dev

- `smoke-test.cjs` + `leaflet-src.js` (dev-only, not served): headless check
  that every layers-control entry is a real Leaflet layer. Run `node
  smoke-test.cjs` after editing `lines.js` or `app.js`.
- Leaflet's `L.control.layers()` does **not** support nested overlay groups —
  keep every overlay entry a real `L.Layer` (this crashed the page once:
  "e.options is undefined").

## Basemap

OpenStreetMap standard tiles (`tile.openstreetmap.org`) — free, **no API key
required**. Note: the OSM tile usage policy requires a proper User-Agent, which
browsers send automatically; bare `curl` requests get placeholder tiles.

CARTO basemaps (`basemaps.cartocdn.com`) were removed as the default because
they now serve an "API KEY REQUIRED" placeholder tile without a key. A commented
re-enable snippet lives in `app.js` — any CARTO/MapTiler/Stadia key can be wired
in there.

## Data provenance

Route/stop geometry from the NYC Planning labs layers API (public Carto
servers), repackaged by [chriswhong/mapboxgl-nyc-subway](https://github.com/chriswhong/mapboxgl-nyc-subway).
Colors match the official MTA palette as used by ZoLa.