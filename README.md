# MTA Service Map

> **Work in progress.** The goal of this project is to give a quick visual
> reference of where there are problems on the MTA — which lines and track
> sections are affected by service disruptions, where there is no service
> (skipped or suspended stops), and which stations have issues.

Web map of the New York City Subway with live service alerts, served from
the `mtamap-ai` VM.

## Deployment

**Requirements:** Python 3.9+ (standard library only — nothing to
pip-install), systemd, and outbound HTTPS to `api-endpoint.mta.info` for
live alerts.

### Quick start (no install)

```sh
python3 server.py
# → http://localhost:8080
```

### Install as a service

```sh
./install.sh
```

The script copies the app to its install prefix, creates a systemd service
(`mta-service-map.service`), enables and starts it, then verifies it
responds. Running as root (or with passwordless sudo) does a **system
install** (`/opt/mta-service-map`); otherwise it does a **per-user install**
(`~/.local/share/mta-service-map` + `~/.config/systemd/user/`, with
`loginctl enable-linger` so it starts at boot).

| Option | Default | Meaning |
|---|---|---|
| `--port N` | `8080` | port to serve on |
| `--prefix DIR` | see above | install location |
| `--uninstall` | — | stop + remove the service and files |

### Updating

```sh
git pull && ./install.sh    # re-copy the app and restart the service
```

> The MTA's data terms require apps to fetch feeds from their own server —
> this app does (via `/api/alerts`), so deploying it this way is compliant.

## Files

| File | Purpose |
|---|---|
| `index.html` | Page shell (Leaflet from unpkg CDN) + alerts panel styles |
| `server.py` | **Serves the app AND `/api/alerts`** — proxies + normalizes the MTA service-alerts feed (replaces bare `http.server`) |
| `install.sh` | Installer: copies the app + sets up the systemd service (`--port`, `--prefix`, `--uninstall`) |
| `lines.js` | **Line families, colors, service patterns — edit this to add/rename layers** |
| `app.js` | Map logic: lines, stations, alert overlays, alerts panel, layer control |
| `data/routes.geojson` | Subway line geometry (739 segments, grouped by service pattern via the `name` property) |
| `data/stops.geojson` | 494 station points (`name`, `line` properties) |
| `data/gtfs-stops.json` | MTA GTFS `stop_id` → `{name, lat, lon}` (1,497 entries) for alert station resolution |

## Service alerts

`server.py` fetches the MTA subway alerts feed (GTFS-RT JSON —
`api-endpoint.mta.info/Dataservice/mtagtfsfeeds/camsys%2Fsubway-alerts.json`,
free, **no API key required**), caches it 5 min in memory, and normalizes it
into three buckets shown on the map:

| Bucket | MTA `alert_type`s | Map treatment |
|---|---|---|
| **No service** | Planned - Stops Skipped, Planned - Suspended, No Scheduled Service | dark dashed track overlay + ✕ markers at affected stations |
| **Service disruptions** | Part Suspended, Reroute, Express to Local, Reduced Service, Boarding Change, Extra Service, schedule changes | pink dashed track overlay |
| **Station issues** | Station Notice | ! markers at the station |

Each entry in the right-hand panel shows the alert type, affected lines
(colored bullets), time period, summary, and a "Show on map" button.
System-wide schedule alerts (feed route codes `FS`/`H`) are panel-only.
Feed route codes `GS` (42 St Shuttle), `6X`, `7X`, `W` are mapped to the
nearest service patterns in `app.js` (`patternsForRoute`).

The MTA data terms require fetching feeds from your own server, so the page
never calls the MTA directly — everything goes through `/api/alerts`.

## User preferences

Line families (checkboxes in the bottom-left legend), alert categories,
basemap (Muted/Standard), the stations layer, the map position/zoom, and the
collapsed state of the alerts panel and its sections are persisted in a
first-party cookie (`mtamap`, 1-year expiry), so a reload restores the same
view. Clearing the cookie resets to defaults.

On a first load with no saved position, the map tries browser geolocation
(note: browsers only allow geolocation over HTTPS or localhost — on plain
HTTP it is denied) and falls back to fitting the full MTA system into the
viewable area.

## Browser console API

```js
mtaMap.highlight(['4-5-6'])   // emphasize patterns, dim the rest, zoom to fit
mtaMap.highlight(['E', 'A-C'])
mtaMap.clear()                // restore default styling and view
mtaMap.layers                 // pattern name -> Leaflet layer group
mtaMap.alerts                 // latest /api/alerts payload
mtaMap.refreshAlerts()        // re-fetch alerts and redraw
```

## Dev

- `smoke-test.cjs` + `leaflet-src.js` (dev-only, not served): headless check
  that every layers-control entry is a real Leaflet layer. Run `node
  smoke-test.cjs` after editing `lines.js` or `app.js`.
- `clip-test.cjs` (dev-only): runs the production clip code (extracted from
  the marked `CLIP-HELPERS` block in `app.js`) against the live alerts
  payload — verifies alert overlays clip to the section around affected
  stations instead of the whole line.
- Alert overlays are clipped geographically: affected stations are projected
  onto the route geometry, the pattern's rings are stitched endpoint-to-
  endpoint, and the continuous section between the outermost stations is
  drawn (with ~240 m padding). Stations that don't land on the geometry fall
  back to the full line.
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

## License

**Code:** [GPL-3.0](LICENSE) — Copyright (C) 2026 Brian R. Stuckey.

**Data:** the GeoJSON files come from public/open sources as credited above
(NYC Planning layers data; MTA GTFS stops) and are not covered by the code
license. Live service alerts are fetched at runtime from the MTA's public
feeds and are not redistributed by this project.

**Disclaimer:** this project is not affiliated with, endorsed by, or sponsored
by the Metropolitan Transportation Authority. "MTA" is used descriptively;
subway service data comes from the MTA's public feeds.