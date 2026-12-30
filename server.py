#!/usr/bin/env python3
"""MTA Service Map server.

Serves the static web app plus a /api/alerts endpoint that proxies the MTA
subway service-alerts feed (GTFS-RT JSON, free — no API key required),
normalizes it, and caches it in memory for 5 minutes.

The MTA data terms require apps to fetch feeds from their own server, so the
page never talks to the MTA directly — everything goes through here.
"""

import json
import os
import time
import urllib.request
from datetime import date, datetime, timedelta
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from zoneinfo import ZoneInfo

NYC = ZoneInfo("America/New_York")

APP_DIR = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("PORT", "8080"))

ALERTS_URL = (
    "https://api-endpoint.mta.info/Dataservice/"
    "mtagtfsfeeds/camsys%2Fsubway-alerts.json"
)
STOPS_FILE = os.path.join(APP_DIR, "data", "gtfs-stops.json")
CACHE_TTL = 300  # seconds

# MTA alert_type -> display bucket. Everything else is a service disruption.
NO_SERVICE_TYPES = {
    "Planned - Stops Skipped",
    "Planned - Suspended",
    "No Scheduled Service",
}
STATION_ISSUE_TYPES = {"Station Notice"}

# System-wide schedule alerts use these internal route codes; they have no
# single line to highlight on the map (panel-only).
SYSTEM_WIDE_ROUTES = {"FS", "H"}

# --- weekend / holiday filtering ---
# The user wants routine weekend & holiday schedule changes ignored; only
# substantive disruptions stay on the map. An alert is hidden when:
#   1. its MTA alert_type is a pure schedule change, or
#   2. its text mentions a holiday/weekend routine, or
#   3. its whole active period falls on weekend/holiday days.
# Alerts that span weekdays (even partly) are kept.
SCHEDULE_CHANGE_TYPES = {"Saturday Schedule", "Sunday Schedule"}

HOLIDAY_KEYWORDS = (
    "new year", "thanksgiving", "christmas", "holiday", "weekend",
    "saturday schedule", "sunday schedule", "juneteenth", "july 4",
    "fourth of july", "labor day", "memorial day", "veterans day",
    "martin luther", "presidents day", "columbus day",
)


def _nth_weekday(year, month, weekday, n):
    """nth `weekday` (Mon=0) of a month, 1-based n."""
    d = date(year, month, 1)
    d += timedelta((weekday - d.weekday()) % 7)
    return d + timedelta(7 * (n - 1))


def _last_weekday(year, month, weekday):
    d = date(year + (month == 12), (month % 12) + 1, 1) - timedelta(days=1)
    while d.weekday() != weekday:
        d -= timedelta(days=1)
    return d


def is_non_service_day(d):
    """Weekend or US holiday (incl. Christmas Eve / New Year's Eve)."""
    if d.weekday() >= 5:  # Saturday / Sunday
        return True
    if (d.month, d.day) in {
        (1, 1), (7, 4), (12, 25), (6, 19), (11, 11), (12, 24), (12, 31),
    }:
        return True
    floating = {
        1: _nth_weekday(d.year, 1, 0, 3),   # Martin Luther King Jr. Day
        2: _nth_weekday(d.year, 2, 0, 3),   # Presidents Day
        5: _last_weekday(d.year, 5, 0),     # Memorial Day
        9: _nth_weekday(d.year, 9, 0, 1),   # Labor Day
        10: _nth_weekday(d.year, 10, 0, 2), # Columbus Day
        11: _nth_weekday(d.year, 11, 4, 4), # Thanksgiving
    }
    return d == floating.get(d.month)


def _period_days(active_period):
    days = set()
    for p in active_period or []:
        try:
            start = datetime.fromtimestamp(p.get("start", 0), NYC)
            end = datetime.fromtimestamp(p.get("end", p.get("start", 0)), NYC)
        except (ValueError, OSError, OverflowError):
            continue
        d = start.date()
        while d <= end.date():
            days.add(d)
            d += timedelta(days=1)
    return days


def is_weekend_holiday(a):
    if a.get("type") in SCHEDULE_CHANGE_TYPES:
        return True
    text = (a.get("summary", "") + " " + a.get("description", "")).lower()
    if any(k in text for k in HOLIDAY_KEYWORDS):
        return True
    days = _period_days(a.get("active_period"))
    if days and all(is_non_service_day(d) for d in days):
        return True
    return False


def is_current(a):
    """True when the alert's active period includes right now.

    Future (and past) alerts are not shown — only what is active at this
    moment. An open-ended period (no `end`) counts as current.
    """
    now = time.time()
    periods = a.get("active_period") or []
    if not periods:
        return False
    for p in periods:
        start = p.get("start")
        if start is None:
            continue
        end = p.get("end")
        if start <= now and (end is None or now <= end):
            return True
    return False

_cache = {"at": 0.0, "payload": None}


def load_stops():
    """stop_id -> {name, lat, lon} from the bundled MTA GTFS stops list."""
    try:
        with open(STOPS_FILE) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def text_of(field):
    """GTFS-RT TranslatedString -> plain English text ('' if absent)."""
    if not field:
        return ""
    entries = field.get("translation", []) if isinstance(field, dict) else field
    for e in entries:
        if e.get("language") == "en":
            return e.get("text", "")
    return entries[0].get("text", "") if entries else ""


def transform(feed, stops):
    """Normalize the MTA alerts feed into buckets for the map.

    Returns (alerts, hidden_weekend_holiday, hidden_not_current) — weekend/
    holiday routine changes and alerts not active right now are filtered out.
    """
    alerts = []
    hidden = 0
    hidden_future = 0
    for ent in feed.get("entity", []):
        a = ent.get("alert")
        if not a:
            continue
        ma = a.get("transit_realtime.mercury_alert", {})
        atype = ma.get("alert_type", "")
        if atype in NO_SERVICE_TYPES:
            bucket = "no_service"
        elif atype in STATION_ISSUE_TYPES:
            bucket = "station_issue"
        else:
            bucket = "disruption"

        routes = []
        for ie in a.get("informed_entity", []):
            r = ie.get("route_id")
            if r and r not in routes:
                routes.append(r)

        # Station markers: for "Stops Skipped" alerts the MTA puts ONLY the
        # skipped stops in informed_entity (affected_stations is the wider
        # express section), so mark just those. For suspensions / no-scheduled-
        # service the whole affected section is out of service — use the
        # feed's affected_stations there (falling back to informed entities).
        if atype == "Planned - Stops Skipped":
            station_src = a.get("informed_entity", [])
        else:
            station_src = ma.get("affected_stations") or a.get("informed_entity", [])
        stations = {}
        for ie in station_src:
            sid = ie.get("stop_id")
            if not sid:
                continue
            s = stops.get(sid)
            if not s:
                continue
            if sid not in stations:
                stations[sid] = {
                    "stop_id": sid,
                    "name": s["name"],
                    "lat": s["lat"],
                    "lon": s["lon"],
                    "routes": [],
                }
            r = ie.get("route_id")
            if r and r not in stations[sid]["routes"]:
                stations[sid]["routes"].append(r)

        entry = {
            "id": ent.get("id"),
            "bucket": bucket,
            "type": atype,
            "routes": routes,
            "system_wide": bool(routes) and all(r in SYSTEM_WIDE_ROUTES for r in routes),
            "stations": list(stations.values()),
            "summary": text_of(a.get("header_text")),
            "description": text_of(a.get("description_text")),
            "period": text_of(ma.get("human_readable_active_period")),
            "active_period": a.get("active_period", []),
        }
        if is_weekend_holiday(entry):
            hidden += 1
            continue
        if not is_current(entry):
            hidden_future += 1
            continue
        alerts.append(entry)
    return alerts, hidden, hidden_future


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=APP_DIR, **kwargs)

    def do_GET(self):
        if self.path.split("?")[0] == "/api/alerts":
            self.send_alerts()
            return
        super().do_GET()

    def send_alerts(self):
        global _cache
        now = time.time()
        fresh = _cache["payload"] is not None and now - _cache["at"] < CACHE_TTL
        if fresh:
            payload = _cache["payload"]
        else:
            try:
                req = urllib.request.Request(
                    ALERTS_URL, headers={"User-Agent": "MTA-Service-Map/1.0"}
                )
                with urllib.request.urlopen(req, timeout=30) as r:
                    feed = json.load(r)
                alerts, hidden, hidden_future = transform(feed, load_stops())
                payload = {
                    "fetched_at": int(now),
                    "feed_timestamp": feed.get("header", {}).get("timestamp"),
                    "alerts": alerts,
                    "hidden_weekend_holiday": hidden,
                    "hidden_not_current": hidden_future,
                }
                _cache = {"at": now, "payload": payload}
            except Exception as exc:  # noqa: BLE001 - serve stale if we have it
                if _cache["payload"] is None:
                    self.send_error(502, "MTA feed unavailable: %s" % exc)
                    return
                payload = dict(_cache["payload"], stale=True, error=str(exc))
        body = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):  # keep the journal quiet
        pass


if __name__ == "__main__":
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print("MTA Service Map serving on :%d" % PORT, flush=True)
    server.serve_forever()