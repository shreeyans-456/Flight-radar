"""
Flight Radar - local server
===========================
Run:  python server.py      then open  http://localhost:8000

What this file does:
  1. Serves the web page (files in the "public" folder).
  2. Acts as a middle-man ("proxy") between the page and the free flight APIs:
       /api/planes   -> live aircraft near a point   (adsb.fi, fallback adsb.lol)
       /api/route    -> where a flight is going      (adsbdb.com)
       /api/geocode  -> turn "Mumbai" into lat/lon   (OpenStreetMap Nominatim)
  Going through our own server avoids browser security blocks (CORS),
  lets us cache answers, and keeps us polite to the free APIs' rate limits.

Only uses Python's standard library - nothing to install.
"""

import json
import math
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("PORT", 8000))
# On your PC only this computer can connect (127.0.0.1). Hosting services like Render
# set the PORT variable, and then we listen on all addresses so the internet can reach us.
HOST = os.environ.get("HOST", "0.0.0.0" if "PORT" in os.environ else "127.0.0.1")
PUBLIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "public")
USER_AGENT = "flight-radar-app/0.2"

# ---------------------------------------------------------------- helpers

_cache = {}
_cache_lock = threading.Lock()


def cache_get(key):
    with _cache_lock:
        item = _cache.get(key)
        if item and item[0] > time.time():
            return item[1]
        return None


def cache_set(key, value, ttl):
    with _cache_lock:
        _cache[key] = (time.time() + ttl, value)
        if len(_cache) > 5000:  # keep memory small
            now = time.time()
            for k in [k for k, v in _cache.items() if v[0] < now]:
                del _cache[k]


def fetch_json(url, data=None, timeout=12):
    headers = {"User-Agent": USER_AGENT, "Accept": "application/json"}
    if data is not None:
        data = json.dumps(data).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


class Busy(Exception):
    """Too many people are waiting for the same rate-limited API."""


class Throttle:
    """Make sure we call an API at most once every `interval` seconds.
    If a caller would have to wait longer than `max_wait`, raise Busy instead of queueing forever."""

    def __init__(self, interval):
        self.interval = interval
        self.lock = threading.Lock()
        self.last = 0.0

    def wait(self, max_wait=6):
        if not self.lock.acquire(timeout=max_wait):
            raise Busy()
        try:
            delay = self.last + self.interval - time.time()
            if delay > 0:
                time.sleep(delay)
            self.last = time.time()
        finally:
            self.lock.release()


adsbfi_throttle = Throttle(1.1)     # adsb.fi asks for max 1 request/second
nominatim_throttle = Throttle(1.1)  # Nominatim asks for max 1 request/second


def distance_km(lat1, lon1, lat2, lon2):
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


# ---------------------------------------------------------------- live planes


def normalize_plane(ac, lat, lon):
    """Turn the raw ADS-B record into a small, friendly object."""
    if ac.get("lat") is None or ac.get("lon") is None:
        return None
    alt = ac.get("alt_baro")
    on_ground = alt == "ground"
    return {
        "hex": ac.get("hex"),
        "callsign": (ac.get("flight") or "").strip(),
        "registration": ac.get("r"),
        "type": ac.get("t"),
        "aircraft": ac.get("desc"),
        "lat": ac["lat"],
        "lon": ac["lon"],
        "altitude_ft": None if on_ground else (alt if isinstance(alt, (int, float)) else ac.get("alt_geom")),
        "on_ground": on_ground,
        "speed_kts": ac.get("gs"),
        "track": ac.get("track", ac.get("true_heading")),
        "vertical_rate": ac.get("baro_rate", ac.get("geom_rate")),
        "squawk": ac.get("squawk"),
        "emergency": ac.get("emergency") not in (None, "none"),
        "seen": ac.get("seen", 0),
        "distance_km": round(distance_km(lat, lon, ac["lat"], ac["lon"]), 1),
    }


def get_planes(lat, lon, radius_km):
    radius_nm = max(1, min(250, round(radius_km / 1.852)))  # APIs use nautical miles, max 250
    key = ("planes", round(lat, 2), round(lon, 2), radius_nm)
    cached = cache_get(key)
    if cached:
        return cached

    raw, source = None, None
    try:
        adsbfi_throttle.wait()
        data = fetch_json(f"https://opendata.adsb.fi/api/v2/lat/{lat}/lon/{lon}/dist/{radius_nm}")
        raw, source = data.get("aircraft", data.get("ac", [])), "adsb.fi"
    except Busy:
        # Lots of visitors at once: hand back the last answer for this area if we have one.
        stale = _last_planes.get(key)
        if stale:
            return stale
        raise
    except Exception as e:
        print(f"[planes] adsb.fi failed ({e}), trying adsb.lol")
        data = fetch_json(f"https://api.adsb.lol/v2/point/{lat}/{lon}/{radius_nm}")
        raw, source = data.get("ac", []), "adsb.lol"

    planes = [p for p in (normalize_plane(ac, lat, lon) for ac in raw) if p]
    planes.sort(key=lambda p: p["distance_km"])
    result = {"source": source, "time": time.time(), "count": len(planes), "planes": planes}
    cache_set(key, result, 5)
    if len(_last_planes) > 500:
        _last_planes.clear()
    _last_planes[key] = result
    return result


_last_planes = {}  # newest answer per area, used when we're too busy to ask again


# ---------------------------------------------------------------- routes


def airport(a):
    if not a:
        return None
    return {
        "name": a.get("name"),
        "city": a.get("municipality"),
        "country": a.get("country_name"),
        "iata": a.get("iata_code"),
        "icao": a.get("icao_code"),
        "country_iso": a.get("country_iso_name"),  # e.g. "IN" - used for domestic vs international
        "lat": a.get("latitude"),
        "lon": a.get("longitude"),
    }


def get_route(callsign):
    callsign = callsign.strip().upper()
    key = ("route", callsign)
    cached = cache_get(key)
    if cached:
        return cached
    result = {"callsign": callsign, "found": False}
    try:
        data = fetch_json(f"https://api.adsbdb.com/v0/callsign/{urllib.parse.quote(callsign)}")
        fr = (data.get("response") or {}).get("flightroute") if isinstance(data.get("response"), dict) else None
        if fr:
            airline = fr.get("airline") or {}
            result = {
                "callsign": callsign,
                "found": True,
                "flight_number": fr.get("callsign_iata"),
                "airline": airline.get("name"),
                "origin": airport(fr.get("origin")),
                "destination": airport(fr.get("destination")),
            }
        cache_set(key, result, 6 * 3600)
    except urllib.error.HTTPError as e:
        if e.code == 404:  # unknown callsign - remember that too
            cache_set(key, result, 6 * 3600)
        else:
            raise
    return result


# ---------------------------------------------------------------- place search


AIRPORT_WORDS = re.compile(r"\b(airport|airfield|aerodrome|terminal)\b", re.IGNORECASE)


def join_name(parts):
    """'Mumbai', 'Mumbai', 'Maharashtra', 'India' -> 'Mumbai, Maharashtra, India'"""
    return ", ".join(dict.fromkeys(p for p in parts if p))


def photon_search(q, lat=None, lon=None, airports_only=False):
    """Photon (photon.komoot.io): free OpenStreetMap search that is friendly to apps on cloud servers."""
    params = {"q": q, "limit": 6}
    if lat is not None and lon is not None:
        params.update(lat=round(lat, 3), lon=round(lon, 3))  # rank results near the map first
    url = "https://photon.komoot.io/api/?" + urllib.parse.urlencode(params)
    if airports_only:
        url += "&osm_tag=aeroway:aerodrome"
    out = []
    for f in fetch_json(url).get("features", []):
        pr = f.get("properties") or {}
        lon_, lat_ = f["geometry"]["coordinates"][:2]
        out.append({
            "name": join_name([pr.get("name"), pr.get("city") or pr.get("county"), pr.get("state"), pr.get("country")]),
            "lat": lat_,
            "lon": lon_,
        })
    return out


def nominatim_search(q):
    nominatim_throttle.wait()
    url = "https://nominatim.openstreetmap.org/search?" + urllib.parse.urlencode({"q": q, "format": "json", "limit": 6})
    return [{"name": d["display_name"], "lat": float(d["lat"]), "lon": float(d["lon"])} for d in fetch_json(url)]


def openmeteo_search(q):
    url = "https://geocoding-api.open-meteo.com/v1/search?" + urllib.parse.urlencode({"name": q, "count": 6})
    return [
        {"name": join_name([d.get("name"), d.get("admin1"), d.get("country")]), "lat": d["latitude"], "lon": d["longitude"]}
        for d in fetch_json(url).get("results") or []
    ]


def geocode(q, lat=None, lon=None):
    """Find places. Tries Photon first, then Nominatim, then Open-Meteo, so one service
    blocking or failing (Nominatim blocks many cloud servers) doesn't break search."""
    q = q.strip()[:120]
    want_airport = bool(AIRPORT_WORDS.search(q))
    bias = (round(lat, 1), round(lon, 1)) if lat is not None and lon is not None else None
    key = ("geo", q.lower(), bias if want_airport else None)
    cached = cache_get(key)
    if cached is not None:
        return cached

    results, attempts = [], []
    try:
        if want_airport:
            results += photon_search(q, lat, lon, airports_only=True)
        results += photon_search(q, lat, lon)
    except Exception as e:
        attempts.append(f"photon: {e}")
    for name, search in (("nominatim", nominatim_search), ("open-meteo", openmeteo_search)):
        if results:
            break
        try:
            results = search(q)
        except Exception as e:
            attempts.append(f"{name}: {e}")
    if not results and attempts:
        print("[geocode] all services failed:", "; ".join(attempts))
        raise RuntimeError("all place-search services failed")

    # drop near-duplicates (same spot listed twice), keep the best 6
    unique, seen = [], set()
    for r in results:
        spot = (round(r["lat"], 2), round(r["lon"], 2))
        if spot not in seen and r["name"]:
            seen.add(spot)
            unique.append(r)
    unique = unique[:6]
    cache_set(key, unique, 24 * 3600)
    return unique


# ---------------------------------------------------------------- web server


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=PUBLIC_DIR, **kwargs)

    def send_json(self, obj, status=200):
        body = json.dumps(obj).encode()
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass  # the visitor closed or reloaded the page before we answered - nothing to do

    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        if not url.path.startswith("/api/"):
            return super().do_GET()
        q = {k: v[0] for k, v in urllib.parse.parse_qs(url.query).items()}
        try:
            if url.path == "/api/planes":
                lat, lon = float(q["lat"]), float(q["lon"])
                radius = float(q.get("radius", 50))
                if not (-90 <= lat <= 90 and -180 <= lon <= 180):
                    raise ValueError("bad coordinates")
                return self.send_json(get_planes(lat, lon, radius))
            if url.path == "/api/route":
                return self.send_json(get_route(q["callsign"]))
            if url.path == "/api/geocode":
                lat = float(q["lat"]) if "lat" in q else None
                lon = float(q["lon"]) if "lon" in q else None
                return self.send_json(geocode(q["q"], lat, lon))
            return self.send_json({"error": "not found"}, 404)
        except (KeyError, ValueError) as e:
            return self.send_json({"error": f"bad request: {e}"}, 400)
        except Busy:
            return self.send_json({"error": "server busy, retrying shortly"}, 503)
        except Exception as e:
            print(f"[error] {url.path}: {e}")
            return self.send_json({"error": "upstream service failed, try again"}, 502)

    def log_message(self, fmt, *args):
        if args and "/api/" in str(args[0]):
            return  # keep the console quiet for API polling
        super().log_message(fmt, *args)


if __name__ == "__main__":
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    server.daemon_threads = True
    print(f"Flight Radar running at  http://localhost:{PORT}   (listening on {HOST}, Ctrl+C to stop)", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
