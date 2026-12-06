// Flight Radar — front end
// Talks only to our own server (server.py), which talks to the flight APIs.

const REFRESH_MS = 10_000;          // ask for new positions every 10 s
const ANIMATE_MS = 1_000;           // nudge planes forward every 1 s between refreshes
const DEFAULT_CENTER = { lat: 28.6139, lon: 77.2090, name: "New Delhi" };
const ROUTE_LOOKUPS_PER_REFRESH = 40;
const TRAIL_POINTS = 90;            // ~15 min of history at one point per refresh
const LABELS_MIN_ZOOM = 8;
const LABELS_MAX_PLANES = 60;

// Altitude colour bands — keep in sync with --alt-* in style.css
const ALT_GROUND = "#64748b";
const ALT_BANDS = [
  [5000, "#fb923c"],
  [15000, "#fbbf24"],
  [25000, "#22d3ee"],
  [35000, "#60a5fa"],
  [Infinity, "#c084fc"],
];
const ACCENT = "#34d399";

const state = {
  center: { ...DEFAULT_CENTER },
  radiusKm: 50,
  planes: new Map(),     // hex -> plane data (latest from server, position animated)
  markers: new Map(),    // hex -> Leaflet marker
  routes: new Map(),     // callsign -> route info, or "pending"
  trails: new Map(),     // hex -> [[lat, lon], ...]
  selected: null,        // hex of the selected plane
  filter: "all",
  sort: "distance",
  source: "",
  lastUpdate: 0,
  refreshTimer: null,
  loading: false,
};

// ------------------------------------------------------------------ helpers

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const num = (n) => Math.round(n).toLocaleString();

function distanceKm(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
}

function altColor(p) {
  if (p.on_ground) return ALT_GROUND;
  const a = p.altitude_ft ?? 0;
  return ALT_BANDS.find(([max]) => a < max)[1];
}

const kmh = (p) => (p.speed_kts == null ? null : p.speed_kts * 1.852);
const label = (p) => p.callsign || p.registration || p.hex.toUpperCase();

function phase(p) {
  if (p.on_ground) return { text: "On ground", color: ALT_GROUND };
  const v = p.vertical_rate ?? 0;
  if (v > 300) return { text: "Climbing", color: "#34d399" };
  if (v < -300) return { text: "Descending", color: "#fb923c" };
  if ((p.altitude_ft ?? 0) > 20000) return { text: "Cruising", color: "#60a5fa" };
  return { text: "Level flight", color: "#22d3ee" };
}

function compassPoint(deg) {
  return ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(deg / 45) % 8];
}

function fmtAlt(p) {
  if (p.on_ground) return "Ground";
  if (p.altitude_ft == null) return "—";
  return `${num(p.altitude_ft)} ft`;
}

function fmtCoords(lat, lon) {
  return `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? "N" : "S"} ${Math.abs(lon).toFixed(2)}°${lon >= 0 ? "E" : "W"}`;
}

async function api(path) {
  const res = await fetch(path);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function setStatus(text, isError = false) {
  const el = $("#status");
  el.textContent = text;
  el.classList.toggle("error", isError);
  $(".live-pill").classList.toggle("stale", isError);
}

let toastTimer;
function toast(msg, isError = false) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.toggle("error", isError);
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 4500);
}

// ------------------------------------------------------------------ icons

const PLANE_PATH = "M12 1.5c.8 0 1.4.7 1.4 1.5v6l7.6 4.6v2.1l-7.6-2.4v5l2.4 1.9v1.6L12 20.6l-3.8 1.2v-1.6l2.4-1.9v-5L3 15.7v-2.1L10.6 9V3c0-.8.6-1.5 1.4-1.5z";
const planeSvg = (color, stroke = "#070b12") =>
  `<svg viewBox="0 0 24 24"><path fill="${color}" stroke="${stroke}" stroke-width="0.9" d="${PLANE_PATH}"/></svg>`;
const ICON_CLOSE = '<svg viewBox="0 0 14 14"><path d="M2 2l10 10M12 2 2 12"/></svg>';
const ICON_ARROW = '<svg viewBox="0 0 24 24"><path d="M12 19V5M5 12l7-7 7 7"/></svg>';
const ICON_EMPTY = '<svg viewBox="0 0 48 48"><circle cx="24" cy="24" r="20"/><circle cx="24" cy="24" r="12"/><circle cx="24" cy="24" r="4"/><path d="M24 4v40M4 24h40" stroke-dasharray="2 4"/></svg>';

// ------------------------------------------------------------------ map setup

const map = L.map("map", { zoomControl: false, worldCopyJump: true, attributionControl: true })
  .setView([state.center.lat, state.center.lon], 9);
L.control.zoom({ position: "bottomright" }).addTo(map);
map.attributionControl.setPrefix(false);

// Free dark base map (Esri) + a separate layer with place names on top.
const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas";
L.tileLayer(`${ESRI}/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}`, {
  maxZoom: 16,
  attribution: 'Map © Esri, HERE, Garmin, © <a href="https://www.openstreetmap.org/copyright">OSM</a> · Flights: <a href="https://adsb.fi">adsb.fi</a>, <a href="https://www.adsbdb.com">adsbdb</a> · <a href="https://leafletjs.com">Leaflet</a>',
}).addTo(map);
L.tileLayer(`${ESRI}/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}`, { maxZoom: 16 }).addTo(map);

// Radar: radius circle, two inner range rings, a rotating sweep and the centre dot.
const radiusCircle = L.circle([state.center.lat, state.center.lon], {
  radius: state.radiusKm * 1000,
  color: ACCENT, weight: 1.2, opacity: 0.55, fillColor: ACCENT, fillOpacity: 0.035, interactive: false,
}).addTo(map);
const rangeRings = [1, 2].map((i) => L.circle([state.center.lat, state.center.lon], {
  radius: (state.radiusKm * 1000 * i) / 3,
  color: ACCENT, weight: 1, opacity: 0.22, dashArray: "2 6", fill: false, interactive: false,
}).addTo(map));
const sweepMarker = L.marker([state.center.lat, state.center.lon], {
  icon: L.divIcon({ className: "sweep-marker", html: '<div class="sweep"></div>', iconSize: [0, 0] }),
  interactive: false, keyboard: false, zIndexOffset: -2000,
}).addTo(map);
const centerMarker = L.marker([state.center.lat, state.center.lon], {
  icon: L.divIcon({ className: "center-marker", html: '<div class="dot"></div>', iconSize: [0, 0] }),
  interactive: false, keyboard: false, zIndexOffset: -1000,
}).addTo(map);

// Selected plane: where it has been (solid) and where it is heading (dashed).
const trailLine = L.polyline([], { weight: 2.5, opacity: 0.85, interactive: false, lineCap: "round" }).addTo(map);
const projLine = L.polyline([], { color: "#ffffff", weight: 1.4, opacity: 0.45, dashArray: "3 7", interactive: false }).addTo(map);

function updateSweep() {
  const el = sweepMarker.getElement()?.firstElementChild;
  if (!el) return;
  const b = radiusCircle.getBounds();
  const a = map.latLngToLayerPoint(b.getSouthWest());
  const c = map.latLngToLayerPoint(b.getNorthEast());
  const w = Math.abs(c.x - a.x);
  el.style.width = el.style.height = `${w}px`;
  el.style.marginLeft = el.style.marginTop = `${-w / 2}px`;
  el.classList.remove("hide");
}
map.on("zoomstart", () => sweepMarker.getElement()?.firstElementChild?.classList.add("hide"));
map.on("zoomend", () => { updateSweep(); updateLabels(); });

function updateLabels() {
  const off = map.getZoom() < LABELS_MIN_ZOOM || state.planes.size > LABELS_MAX_PLANES;
  map.getContainer().classList.toggle("labels-off", off);
}

function planeIcon(p) {
  const selected = p.hex === state.selected;
  return L.divIcon({
    className: "plane-marker" + (selected ? " selected" : ""),
    html: `<div class="rot" style="transform:rotate(${p.track ?? 0}deg)">${planeSvg(altColor(p))}</div>` +
          `<span class="plane-label">${esc(label(p))}</span>`,
    iconSize: [26, 26],
    iconAnchor: [13, 13],
  });
}

// Clicking empty map: first click closes an open card, otherwise scan that spot.
map.on("click", (e) => {
  if (state.selected) return closeDetails();
  setCenter(e.latlng.lat, e.latlng.lng, "Selected spot", { fly: false });
});

// ------------------------------------------------------------------ location

function setCenter(lat, lon, name, { fly = true } = {}) {
  state.center = { lat, lon, name };
  const ll = [lat, lon];
  for (const layer of [centerMarker, sweepMarker, radiusCircle, ...rangeRings]) layer.setLatLng(ll);
  $("#place-name").textContent = name;
  $("#place-coords").textContent = fmtCoords(lat, lon);
  if (fly) flyToCenter(ll, zoomForRadius(state.radiusKm), 1.2);
  else updateSweep();
  clearPlanes();
  refresh();
}

function setRadius(km) {
  state.radiusKm = km;
  radiusCircle.setRadius(km * 1000);
  rangeRings.forEach((ring, i) => ring.setRadius((km * 1000 * (i + 1)) / 3));
  document.querySelectorAll("#radius button").forEach((b) => b.classList.toggle("active", Number(b.dataset.km) === km));
  flyToCenter([state.center.lat, state.center.lon], zoomForRadius(km), 0.8);
  updateSweep();
  clearPlanes();
  refresh();
}

// The panels cover part of the map, so shift the view to put a point in the middle
// of the area you can actually see (right of the sidebar, or above the phone sheet).
function visibleCenter(latlng, zoom) {
  const sb = $("#sidebar").getBoundingClientRect();
  const mobile = window.innerWidth <= 760;
  const shift = mobile ? L.point(0, sb.height / 2) : L.point(-(sb.right / 2), 0);
  return map.unproject(map.project(latlng, zoom).add(shift), zoom);
}

function flyToCenter(latlng, zoom, duration) {
  map.flyTo(visibleCenter(L.latLng(latlng), zoom), zoom, { duration });
}

function zoomForRadius(km) {
  return km <= 10 ? 11 : km <= 25 ? 10 : km <= 50 ? 9 : km <= 100 ? 8 : 7;
}

function locateMe() {
  const btn = $("#locate");
  if (!navigator.geolocation) {
    toast("Your browser can't share location — search for a place instead.", true);
    return;
  }
  btn.classList.add("busy");
  setStatus("Asking for your location…");
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      btn.classList.remove("busy");
      setCenter(pos.coords.latitude, pos.coords.longitude, "Your location");
    },
    () => {
      btn.classList.remove("busy");
      toast(`Location unavailable — showing ${state.center.name}. Search or click the map.`);
      if (!state.lastUpdate) setCenter(state.center.lat, state.center.lon, state.center.name);
    },
    { enableHighAccuracy: false, timeout: 10_000, maximumAge: 300_000 },
  );
}

// ------------------------------------------------------------------ data refresh

function clearPlanes() {
  for (const m of state.markers.values()) m.remove();
  state.markers.clear();
  state.planes.clear();
  state.trails.clear();
  state.lastUpdate = 0;
  closeDetails();
  renderAll();
}

async function refresh() {
  clearTimeout(state.refreshTimer);
  state.refreshTimer = setTimeout(refresh, REFRESH_MS);
  if (state.loading || document.hidden) return;
  state.loading = true;

  const { lat, lon } = state.center;
  try {
    const data = await api(`/api/planes?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}&radius=${state.radiusKm}`);
    // Ignore answers for an old location (user moved while we were waiting).
    if (lat !== state.center.lat || lon !== state.center.lon) return;
    state.source = data.source;
    state.lastUpdate = Date.now();
    applyPlanes(data.planes);
    restartRefreshBar();
    updateStatusLine();
    lookupRoutes();
  } catch (err) {
    setStatus(`Connection problem — retrying…`, true);
    toast(`Couldn't load flights: ${err.message}`, true);
  } finally {
    state.loading = false;
  }
}

function applyPlanes(list) {
  const now = Date.now();
  const seen = new Set();

  for (const p of list) {
    seen.add(p.hex);
    // remember where/when this position was true, for smooth animation
    p._baseLat = p.lat;
    p._baseLon = p.lon;
    p._baseTime = now - (p.seen || 0) * 1000;
    state.planes.set(p.hex, p);

    const trail = state.trails.get(p.hex) || [];
    const last = trail[trail.length - 1];
    if (!last || last[0] !== p.lat || last[1] !== p.lon) trail.push([p.lat, p.lon]);
    if (trail.length > TRAIL_POINTS) trail.shift();
    state.trails.set(p.hex, trail);

    let marker = state.markers.get(p.hex);
    if (!marker) {
      marker = L.marker([p.lat, p.lon], { icon: planeIcon(p), riseOnHover: true, keyboard: false })
        .on("click", () => selectPlane(p.hex))
        .addTo(map);
      state.markers.set(p.hex, marker);
    } else {
      marker.setLatLng([p.lat, p.lon]);
      marker.setIcon(planeIcon(p));
    }
    if (p.hex === state.selected) marker.setZIndexOffset(1000);
  }

  // planes that left the area
  for (const [hex, marker] of state.markers) {
    if (!seen.has(hex)) {
      marker.remove();
      state.markers.delete(hex);
      state.planes.delete(hex);
      state.trails.delete(hex);
      if (state.selected === hex) closeDetails();
    }
  }

  updateLabels();
  renderAll();
}

// Move each plane forward along its heading using its speed (dead reckoning),
// so the map feels live between the 10-second refreshes.
function animate() {
  const now = Date.now();
  for (const [hex, p] of state.planes) {
    if (p.on_ground || !p.speed_kts || p.track == null) continue;
    const secs = Math.min((now - p._baseTime) / 1000, 20);
    const distKm = (p.speed_kts * 1.852 * secs) / 3600;
    const rad = (p.track * Math.PI) / 180;
    p.lat = p._baseLat + (distKm * Math.cos(rad)) / 111.32;
    p.lon = p._baseLon + (distKm * Math.sin(rad)) / (111.32 * Math.cos((p._baseLat * Math.PI) / 180));
    state.markers.get(hex)?.setLatLng([p.lat, p.lon]);
  }
  updateSelectedPath();
  updateStatusLine();
}

function updateStatusLine() {
  if (!state.lastUpdate) return;
  const ago = Math.round((Date.now() - state.lastUpdate) / 1000);
  setStatus(`Updated ${ago}s ago${state.source ? ` · ${state.source}` : ""}`);
}

function restartRefreshBar() {
  const bar = $("#refresh-fill");
  bar.style.transition = "none";
  bar.style.width = "0%";
  void bar.offsetWidth; // restart the CSS transition
  bar.style.transition = `width ${REFRESH_MS}ms linear`;
  bar.style.width = "100%";
}

// ------------------------------------------------------------------ routes (where is it going?)

async function lookupRoutes() {
  const todo = [...state.planes.values()]
    .sort((a, b) => a.distance_km - b.distance_km)
    .filter((p) => p.callsign && !state.routes.has(p.callsign))
    .slice(0, ROUTE_LOOKUPS_PER_REFRESH);

  // two at a time, to stay friendly with the free API
  const worker = async () => {
    while (todo.length) await fetchRoute(todo.shift().callsign);
  };
  await Promise.all([worker(), worker()]);
}

async function fetchRoute(callsign) {
  if (state.routes.has(callsign)) return state.routes.get(callsign);
  state.routes.set(callsign, "pending");
  try {
    state.routes.set(callsign, await api(`/api/route?callsign=${encodeURIComponent(callsign)}`));
  } catch {
    state.routes.delete(callsign); // try again on a later refresh
    return null;
  }
  renderList();
  const sel = state.planes.get(state.selected);
  if (sel && sel.callsign === callsign) { renderDetails(); updateSelectedPath(); }
  return state.routes.get(callsign);
}

function routeOf(p) {
  const r = state.routes.get(p.callsign);
  return r && r !== "pending" && r.found ? r : null;
}
const routePending = (p) => state.routes.get(p.callsign) === "pending";
const apCode = (a) => a?.iata || a?.icao || "???";

// How far along its route is the plane? Uses airport coordinates from adsbdb.
function routeProgress(p, r) {
  const o = r?.origin, d = r?.destination;
  if (!o?.lat || !d?.lat) return null;
  const flown = distanceKm(o.lat, o.lon, p.lat, p.lon);
  const left = distanceKm(p.lat, p.lon, d.lat, d.lon);
  const total = distanceKm(o.lat, o.lon, d.lat, d.lon);
  const speed = kmh(p);

  // Sanity checks — the community route database is sometimes wrong
  // (e.g. an airline reuses a callsign for the return leg):
  //  1. the plane is far off the straight line between the two airports, or
  //  2. it's flying away from the destination while far from it or still climbing out.
  const offPath = flown + left > total * 1.35 + 150;
  let headingAway = false;
  if (!p.on_ground && p.track != null) {
    const diff = Math.abs(((p.track - bearing(p.lat, p.lon, d.lat, d.lon)) % 360 + 540) % 360 - 180);
    headingAway = diff > 100 && (left > 80 || (p.vertical_rate ?? 0) > 800);
  }
  const suspicious = offPath || headingAway;

  return {
    flown, left, total, suspicious,
    pct: Math.max(0, Math.min(100, (flown / (flown + left)) * 100)),
    // Just after take-off planes are still slow; for long distances assume cruise speed (~780 km/h).
    etaMin: !suspicious && !p.on_ground && speed > 80 ? (left / (left > 200 ? Math.max(speed, 780) : speed)) * 60 : null,
  };
}

function bearing(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180;
  const y = Math.sin((lon2 - lon1) * rad) * Math.cos(lat2 * rad);
  const x = Math.cos(lat1 * rad) * Math.sin(lat2 * rad) - Math.sin(lat1 * rad) * Math.cos(lat2 * rad) * Math.cos((lon2 - lon1) * rad);
  return (Math.atan2(y, x) / rad + 360) % 360;
}

// ------------------------------------------------------------------ sidebar: stats + list

function renderAll() {
  renderStats();
  renderList();
}

function renderStats() {
  const all = [...state.planes.values()];
  const air = all.filter((p) => !p.on_ground);
  const highest = air.reduce((m, p) => ((p.altitude_ft ?? 0) > (m?.altitude_ft ?? -1) ? p : m), null);
  const fastest = air.reduce((m, p) => ((p.speed_kts ?? 0) > (m?.speed_kts ?? -1) ? p : m), null);
  const has = state.lastUpdate > 0;

  $("#st-count").textContent = has ? all.length : "–";
  $("#st-count-sub").textContent = `${state.radiusKm} km range`;
  $("#st-air").textContent = has ? air.length : "–";
  $("#st-air-sub").textContent = has ? `${all.length - air.length} on ground` : " ";
  $("#st-high").innerHTML = highest ? `${(highest.altitude_ft / 1000).toFixed(1)}<small>k ft</small>` : "–";
  $("#st-high-cs").textContent = highest ? label(highest) : " ";
  $("#st-fast").innerHTML = fastest?.speed_kts ? `${Math.round(kmh(fastest))}<small>km/h</small>` : "–";
  $("#st-fast-cs").textContent = fastest?.speed_kts ? label(fastest) : " ";

  $("#cnt-all").textContent = has ? all.length : "";
  $("#cnt-air").textContent = has ? air.length : "";
  $("#cnt-ground").textContent = has ? all.length - air.length : "";
}

function visiblePlanes() {
  let list = [...state.planes.values()];
  if (state.filter === "air") list = list.filter((p) => !p.on_ground);
  if (state.filter === "ground") list = list.filter((p) => p.on_ground);
  const sorters = {
    distance: (a, b) => a.distance_km - b.distance_km,
    altitude: (a, b) => (b.on_ground ? -1 : b.altitude_ft ?? 0) - (a.on_ground ? -1 : a.altitude_ft ?? 0),
    speed: (a, b) => (b.speed_kts ?? 0) - (a.speed_kts ?? 0),
  };
  return list.sort(sorters[state.sort]);
}

function renderList() {
  const ul = $("#flight-list");
  let html;

  if (!state.lastUpdate) {
    html = Array.from({ length: 6 }, () => `
      <li class="flight skeleton">
        <span class="f-icon"></span>
        <div class="f-main"><span class="skel" style="width:45%"></span><span class="skel" style="width:75%;margin-top:6px"></span><span class="skel" style="width:60%;margin-top:6px"></span></div>
      </li>`).join("");
  } else {
    const planes = visiblePlanes();
    if (!planes.length) {
      html = `<li class="empty-state">${ICON_EMPTY}<b>${state.planes.size ? "Nothing matches this filter" : "Quiet skies"}</b>
        ${state.planes.size ? "Try another filter." : "No aircraft in range right now. Try a bigger radius or another spot."}</li>`;
    } else {
      html = planes.map(flightRow).join("");
    }
  }

  // only touch the page when something actually changed (keeps clicks reliable)
  if (html !== ul._lastHtml) {
    ul.innerHTML = html;
    ul._lastHtml = html;
  }
}

function flightRow(p) {
  const r = routeOf(p);
  const color = altColor(p);
  const route = r
    ? `<b>${esc(apCode(r.origin))}</b><span class="arrow">→</span><b>${esc(apCode(r.destination))}</b><span class="city">${esc(r.destination?.city || r.destination?.name || "")}</span>`
    : `<span class="unknown">${routePending(p) ? "Looking up route…" : esc(p.aircraft || p.type || "Route unknown")}</span>`;
  const speed = kmh(p);
  return `
    <li class="flight${p.hex === state.selected ? " selected" : ""}" data-hex="${esc(p.hex)}" style="--c:${color}">
      <span class="f-icon"><div style="transform:rotate(${p.track ?? 0}deg)">${planeSvg(color, "transparent")}</div></span>
      <div class="f-main">
        <div class="f-top">
          <span class="f-cs mono">${esc(label(p))}</span>
          <span class="f-op">${esc(r?.airline || "")}</span>
          <span class="f-dist mono">${p.distance_km} km</span>
        </div>
        <div class="f-route">${route}</div>
        <div class="f-nums mono">
          <span class="alt">${esc(fmtAlt(p))}</span>
          <span>${speed != null ? `${Math.round(speed)} km/h` : "—"}</span>
          ${r && p.type ? `<span>${esc(p.type)}</span>` : ""}
        </div>
      </div>
    </li>`;
}

$("#flight-list").addEventListener("click", (e) => {
  const li = e.target.closest("li[data-hex]");
  if (li) selectPlane(li.dataset.hex, { pan: true });
});

// ------------------------------------------------------------------ details card

function selectPlane(hex, { pan = false } = {}) {
  const prev = state.selected;
  const p = state.planes.get(hex);
  if (!p) return;
  state.selected = hex;
  for (const h of [prev, hex]) {
    const pl = state.planes.get(h);
    const m = state.markers.get(h);
    if (pl && m) { m.setIcon(planeIcon(pl)); m.setZIndexOffset(h === hex ? 1000 : 0); }
  }
  if (pan) map.panTo([p.lat, p.lon], { animate: true });
  if (p.callsign) fetchRoute(p.callsign);
  renderDetails();
  renderList();
  updateSelectedPath();
  $("#details").classList.add("open");
}

function closeDetails() {
  const prev = state.selected;
  state.selected = null;
  $("#details").classList.remove("open");
  const pl = prev && state.planes.get(prev);
  const m = prev && state.markers.get(prev);
  if (pl && m) { m.setIcon(planeIcon(pl)); m.setZIndexOffset(0); }
  updateSelectedPath();
  renderList();
}

function updateSelectedPath() {
  const p = state.planes.get(state.selected);
  if (!p) {
    trailLine.setLatLngs([]);
    projLine.setLatLngs([]);
    return;
  }
  trailLine.setLatLngs([...(state.trails.get(p.hex) || []), [p.lat, p.lon]]);
  trailLine.setStyle({ color: altColor(p) });
  const r = routeOf(p);
  const d = r?.destination;
  const trusted = r && !routeProgress(p, r)?.suspicious;
  projLine.setLatLngs(d?.lat && trusted && !p.on_ground ? [[p.lat, p.lon], [d.lat, d.lon]] : []);
}

function renderDetails() {
  const p = state.planes.get(state.selected);
  if (!p) return;
  const r = routeOf(p);
  const ph = phase(p);
  const color = altColor(p);
  const speed = kmh(p);
  const title = label(p);

  // ---- route / boarding pass
  let routeHtml;
  if (r) {
    const prog = routeProgress(p, r);
    const arrive = prog?.etaMin != null
      ? new Date(Date.now() + prog.etaMin * 60_000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : null;
    routeHtml = `
      <div class="d-airports">
        <div class="ap from"><div class="ap-label">From</div><div class="ap-code">${esc(apCode(r.origin))}</div><div class="ap-city" title="${esc(r.origin?.name)}">${esc(r.origin?.city || r.origin?.name)}</div></div>
        <div class="ap to"><div class="ap-label">To</div><div class="ap-code">${esc(apCode(r.destination))}</div><div class="ap-city" title="${esc(r.destination?.name)}">${esc(r.destination?.city || r.destination?.name)}</div></div>
      </div>
      ${prog ? `
        <div class="progress">
          <div class="rail"></div>
          <div class="done" style="width:${prog.pct}%"></div>
          <span class="dot a"></span><span class="dot b"></span>
          <span class="plane" style="left:${prog.pct}%">${planeSvg(ACCENT, "transparent")}</span>
        </div>
        <div class="progress-meta mono"><span><b>${num(prog.flown)}</b> km flown</span><span><b>${num(prog.left)}</b> km to go</span></div>
        ${prog.suspicious ? '<div class="route-note">⚠ This plane isn\'t heading toward the listed destination — the route database may be wrong for this flight.</div>' : ""}
      ` : ""}
      ${arrive ? `
        <div class="d-eta">
          <div class="tile"><div class="tile-label">Time to arrival</div><div class="tile-value">${prog.etaMin >= 60 ? `${Math.floor(prog.etaMin / 60)}<small>h</small> ${Math.round(prog.etaMin % 60)}<small>m</small>` : `${Math.max(1, Math.round(prog.etaMin))}<small>min</small>`}</div></div>
          <div class="tile"><div class="tile-label">ETA (your time)</div><div class="tile-value">${arrive}</div></div>
        </div>` : ""}`;
  } else {
    routeHtml = routePending(p)
      ? `<div class="no-route"><b>Looking up route…</b>Checking the flight database</div>`
      : `<div class="no-route"><b>Route unknown</b>Private, cargo or military flights often aren't listed</div>`;
  }

  // ---- telemetry
  const altPct = p.on_ground ? 0 : Math.min(100, ((p.altitude_ft ?? 0) / 45000) * 100);
  const spdPct = Math.min(100, ((speed ?? 0) / 1000) * 100);
  const vs = p.vertical_rate ?? 0;
  const vsRot = p.on_ground || Math.abs(vs) < 300 ? 90 : vs > 0 ? 45 : 135;
  const track = p.track ?? 0;

  $("#details").innerHTML = `
    <div class="sheet-handle d-handle" aria-hidden="true"><i></i></div>
    <button class="d-close" type="button" aria-label="Close" onclick="closeDetails()">${ICON_CLOSE}</button>
    <div class="d-op">${esc(r?.airline || p.aircraft || "Unknown operator")}</div>
    <div class="d-title">
      <h2>${esc(title)}</h2>
      ${r?.flight_number && r.flight_number !== title ? `<span class="pill">${esc(r.flight_number)}</span>` : ""}
    </div>
    <div class="d-tags">
      <span class="tag phase" style="--c:${ph.color}"><i></i>${ph.text}</span>
      ${p.type ? `<span class="tag">${esc(p.aircraft || p.type)}</span>` : ""}
    </div>

    <div class="d-route">${routeHtml}</div>

    <div class="d-grid">
      <div class="tile">
        <div class="tile-label">Altitude</div>
        <div class="tile-value">${p.on_ground ? "Ground" : p.altitude_ft != null ? `${num(p.altitude_ft)}<small>ft</small>` : "—"}</div>
        <div class="tile-sub">${!p.on_ground && p.altitude_ft != null ? `${((p.altitude_ft * 0.3048) / 1000).toFixed(1)} km` : "&nbsp;"}</div>
        <div class="gauge"><i style="width:${altPct}%;background:${color}"></i></div>
      </div>
      <div class="tile">
        <div class="tile-label">Ground speed</div>
        <div class="tile-value">${speed != null ? `${Math.round(speed)}<small>km/h</small>` : "—"}</div>
        <div class="tile-sub">${p.speed_kts != null ? `${Math.round(p.speed_kts)} knots` : "&nbsp;"}</div>
        <div class="gauge"><i style="width:${spdPct}%;background:${ACCENT}"></i></div>
      </div>
      <div class="tile tile-flex">
        <svg class="compass" viewBox="0 0 40 40" aria-hidden="true">
          <circle class="ring" cx="20" cy="20" r="18"/>
          <path class="tick" d="M20 2v3M38 20h-3M20 38v-3M2 20h3"/>
          <text x="20" y="11">N</text>
          <g class="needle" style="transform:rotate(${track}deg)"><path d="M20 9l3.5 13h-7z" fill="${ACCENT}"/><path d="M20 31l3.5-9h-7z" fill="#5c677a"/></g>
        </svg>
        <div><div class="tile-label">Heading</div><div class="tile-value">${p.track != null ? `${Math.round(track)}°<small>${compassPoint(track)}</small>` : "—"}</div></div>
      </div>
      <div class="tile tile-flex">
        <span class="vs-arrow" style="--c:${ph.color}"><span style="display:block;transform:rotate(${vsRot}deg)">${ICON_ARROW}</span></span>
        <div><div class="tile-label">Vertical</div><div class="tile-value">${p.on_ground ? "—" : `${vs > 0 ? "+" : ""}${num(vs)}<small>ft/m</small>`}</div></div>
      </div>
    </div>

    <dl class="d-meta">
      <div><dt>Reg</dt><dd>${esc(p.registration || "—")}</dd></div>
      <div><dt>Type</dt><dd>${esc(p.type || "—")}</dd></div>
      <div><dt>Squawk</dt><dd>${esc(p.squawk || "—")}</dd></div>
      <div><dt>From you</dt><dd>${p.distance_km} km</dd></div>
    </dl>
    ${p.emergency ? '<div class="emergency">⚠ Broadcasting an emergency code</div>' : ""}`;
}

// ------------------------------------------------------------------ search

let searchResults = [];
let searchActive = -1;

$("#search-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const q = $("#search").value.trim();
  const box = $("#search-results");
  if (!q) return;
  box.hidden = false;
  box.innerHTML = '<li class="info">Searching…</li>';
  try {
    searchResults = await api(`/api/geocode?q=${encodeURIComponent(q)}`);
    searchActive = -1;
    if (!searchResults.length) {
      box.innerHTML = '<li class="info">No places found.</li>';
      return;
    }
    box.innerHTML = searchResults.map((r, i) => {
      const [head, ...rest] = r.name.split(",");
      return `<li data-i="${i}"><b>${esc(head)}</b><span>${esc(rest.join(",").trim())}</span></li>`;
    }).join("");
  } catch (err) {
    box.innerHTML = `<li class="info">Search failed: ${esc(err.message)}</li>`;
  }
});

function pickSearchResult(i) {
  const r = searchResults[i];
  if (!r) return;
  const name = r.name.split(",")[0];
  $("#search-results").hidden = true;
  $("#search").value = name;
  $("#search").blur();
  setSheet("half");
  setCenter(r.lat, r.lon, name);
}

// On phones, open the sheet fully while searching so the results aren't cut off.
$("#search").addEventListener("focus", () => {
  if (isMobile() && sheet.state !== "full") setSheet("full");
});

$("#search-results").addEventListener("click", (e) => {
  const li = e.target.closest("li[data-i]");
  if (li) pickSearchResult(Number(li.dataset.i));
});

$("#search").addEventListener("keydown", (e) => {
  const box = $("#search-results");
  if (box.hidden || !searchResults.length) return;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    searchActive = (searchActive + (e.key === "ArrowDown" ? 1 : -1) + searchResults.length) % searchResults.length;
    box.querySelectorAll("li").forEach((li, i) => li.classList.toggle("active", i === searchActive));
  } else if (e.key === "Enter" && searchActive >= 0) {
    e.preventDefault();
    pickSearchResult(searchActive);
  }
});

document.addEventListener("click", (e) => {
  if (!e.target.closest("#search-form")) $("#search-results").hidden = true;
});

// ------------------------------------------------------------------ controls & keyboard

$("#locate").addEventListener("click", locateMe);

$("#radius").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-km]");
  if (b && Number(b.dataset.km) !== state.radiusKm) setRadius(Number(b.dataset.km));
});

$("#filter").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-filter]");
  if (!b) return;
  state.filter = b.dataset.filter;
  document.querySelectorAll("#filter button").forEach((x) => x.classList.toggle("active", x === b));
  renderList();
});

$("#sort").addEventListener("change", (e) => {
  state.sort = e.target.value;
  renderList();
});

document.addEventListener("keydown", (e) => {
  const typing = e.target.matches("input, select, textarea");
  if (e.key === "/" && !typing) {
    e.preventDefault();
    $("#search").focus();
    $("#search").select();
  } else if (e.key === "Escape") {
    if (!$("#search-results").hidden) $("#search-results").hidden = true;
    else if (typing) e.target.blur();
    else if (state.selected) closeDetails();
  }
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refresh(); // catch up when you come back to the tab
});

// ------------------------------------------------------------------ phone bottom sheet (drag up / down)
//
// Three resting heights: "peek" (just title + search, map almost full screen),
// "half" (default) and "full" (long list). Drag the handle or title row, or tap the handle.

const sheet = { state: "half", drag: null };
const SHEET_ORDER = ["peek", "half", "full"];
const isMobile = () => window.innerWidth <= 760;

function sheetHeights() {
  const form = $("#search-form");
  const vh = window.innerHeight;
  const full = Math.round(vh * 0.9);
  // "half" must show at least ~2 flights below the stats, even on short phones
  const listTop = $("#flight-list").offsetTop;
  const half = Math.round(Math.min(full - 40, Math.max(vh * 0.54, listTop + 190)));
  return {
    peek: Math.round(form.offsetTop + form.offsetHeight + 8), // just below the search box
    half,
    full,
  };
}

function applySheetHeight(px) {
  document.documentElement.style.setProperty("--sheet-h", `${px}px`);
  document.body.classList.toggle("sheet-full", px > window.innerHeight * 0.72);
}

function setSheet(name) {
  if (!isMobile()) return;
  sheet.state = name;
  applySheetHeight(sheetHeights()[name]);
}

function sheetPointerDown(e) {
  if (!isMobile()) return;
  // let real controls inside the title row (none today, but just in case) work normally
  if (e.target.closest("input, select, a, button:not(.sheet-handle)")) return;
  sheet.drag = {
    startY: e.clientY,
    startH: $("#sidebar").getBoundingClientRect().height,
    startT: performance.now(),
    moved: false,
  };
  $("#sidebar").classList.add("dragging");
  document.body.classList.add("sheet-dragging");
  e.currentTarget.setPointerCapture(e.pointerId);
}

function sheetPointerMove(e) {
  const d = sheet.drag;
  if (!d) return;
  const dy = d.startY - e.clientY;            // positive = finger moved up
  if (Math.abs(dy) > 5) d.moved = true;
  const { peek, full } = sheetHeights();
  // follow the finger, with a little rubber-band past the ends
  let h = d.startH + dy;
  if (h < peek) h = peek - (peek - h) * 0.25;
  if (h > full) h = full + (h - full) * 0.25;
  applySheetHeight(Math.round(h));
}

function sheetPointerUp(e) {
  const d = sheet.drag;
  if (!d) return;
  sheet.drag = null;
  $("#sidebar").classList.remove("dragging");
  document.body.classList.remove("sheet-dragging");

  if (!d.moved) {
    // a tap: small bar → half, half → small bar, full → half
    setSheet(sheet.state === "half" ? "peek" : "half");
    return;
  }
  const heights = sheetHeights();
  const h = $("#sidebar").getBoundingClientRect().height;
  const velocity = (d.startY - e.clientY) / Math.max(1, performance.now() - d.startT); // px per ms, + = up
  let i = SHEET_ORDER.indexOf(sheet.state);
  if (velocity > 0.45) i = SHEET_ORDER.findIndex((n) => heights[n] > h + 10);       // quick flick up
  else if (velocity < -0.45) i = SHEET_ORDER.findLastIndex((n) => heights[n] < h - 10); // quick flick down
  else i = SHEET_ORDER.reduce((best, n, j) =>                                      // slow drag: nearest
    Math.abs(heights[n] - h) < Math.abs(heights[SHEET_ORDER[best]] - h) ? j : best, 0);
  if (i < 0) i = velocity > 0 ? SHEET_ORDER.length - 1 : 0;
  setSheet(SHEET_ORDER[i]);
}

for (const el of [$(".sheet-handle"), $(".brand")]) {
  el.addEventListener("pointerdown", sheetPointerDown);
  el.addEventListener("pointermove", sheetPointerMove);
  el.addEventListener("pointerup", sheetPointerUp);
  el.addEventListener("pointercancel", sheetPointerUp);
}

window.addEventListener("resize", () => {
  if (isMobile()) setSheet(sheet.state);
  else document.body.classList.remove("sheet-full");
});

// Flight card on phones: drag it down to close.
(() => {
  const card = $("#details");
  let drag = null;
  card.addEventListener("pointerdown", (e) => {
    if (!isMobile() || !e.target.closest(".d-handle, .d-op, .d-title") || e.target.closest("button")) return;
    drag = { y: e.clientY, t: performance.now(), dy: 0 };
    card.classList.add("dragging");
    card.setPointerCapture(e.pointerId);
  });
  card.addEventListener("pointermove", (e) => {
    if (!drag) return;
    drag.dy = Math.max(0, e.clientY - drag.y);
    card.style.transform = `translateY(${drag.dy}px)`;
  });
  const end = () => {
    if (!drag) return;
    const fast = drag.dy / Math.max(1, performance.now() - drag.t) > 0.5;
    const shouldClose = drag.dy > 90 || (fast && drag.dy > 30);
    drag = null;
    card.classList.remove("dragging");
    card.style.transform = "";   // glide back up, or down and away if closing
    if (shouldClose) closeDetails();
  };
  card.addEventListener("pointerup", end);
  card.addEventListener("pointercancel", end);
})();

// ------------------------------------------------------------------ start

// place the sheet without the slide animation on first load
$("#sidebar").classList.add("dragging");
setSheet("half");
requestAnimationFrame(() => requestAnimationFrame(() => $("#sidebar").classList.remove("dragging")));
document.fonts?.ready.then(() => setSheet(sheet.state)); // re-measure once web fonts change text sizes
$("#place-name").textContent = "Locating…";
$("#place-coords").textContent = fmtCoords(state.center.lat, state.center.lon);
map.setView(visibleCenter(L.latLng(state.center.lat, state.center.lon), 9), 9);
renderAll();
updateSweep();
setInterval(animate, ANIMATE_MS);
locateMe();
