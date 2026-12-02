
(function () {
  // Short form for selecting HTML elements
  const $ = (id) => document.getElementById(id);

  const POLL_MS = 10000;          // Refreshes vehicle information every 10 seconds
  const STALE_MS = 5 * 60 * 1000; // Checks if GPS data is older than 5 minutes
  const HIDDEN_KEY = 'geofenceit.hiddenFences'; // Stores hidden geofences
  const TRACE_STYLE = { color: '#1a73e8', weight: 4, opacity: 0.85 }; // Vehicle path style

  // Gets the vehicle ID from the URL
  const focusId = Number(new URLSearchParams(location.search).get('vehicle')) || 0;

  // Stores map layers and vehicle information
  let map, fenceLayer, vehicleLayer, traceLayer, crossLayer;
  let fences = [], vehicles = [], events = [];

  const markers = new Map(); // Stores vehicle markers
  const traces = new Map(); // Stores vehicle movement paths

  let traceDay = '', eventsSig = '', alertTarget = 0;
  let firstFit = true, timer;

  // Stores geofences switched off by the user
  let hidden = new Set();
  try { hidden = new Set(JSON.parse(localStorage.getItem(HIDDEN_KEY) || '[]')); } catch (e) { /* ignore */ }

  // Saves geofence selections in the browser
  const saveHidden = () => { try { localStorage.setItem(HIDDEN_KEY, JSON.stringify([...hidden])); } catch (e) { /* ignore */ } };

  // Gets selected geofences
  const selected = () => fences.filter((g) => !hidden.has(g.id));

  // ---------- API communication ----------

  // Sends requests and receives data from the backend
  async function api(url, opts = {}) {
    const o = { method: opts.method || 'GET', headers: { 'Content-Type': 'application/json' } };
    if (o.method === 'POST') o.body = JSON.stringify(opts.body || {});
    const res = await fetch(url, o);

    // Redirects users who are not signed in
    if (res.status === 401) { location.href = '/login.html?next=/home'; throw new Error('Not signed in.'); }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Something went wrong. Try again.');
    return data;
  }

  // Displays error messages
  const setError = (msg) => { $('page-error').textContent = msg; $('page-error').hidden = !msg; };

  // Logs the user out
  $('logout').onclick = async (e) => {
    e.preventDefault();
    try { await api('/api/logout', { method: 'POST' }); } finally { location.href = '/login.html'; }
  };

  // ---------- Geofence calculations ----------

  // Calculates distance between two GPS coordinates
  function haversine(lat1, lng1, lat2, lng2) {
    const R = 6371000, rad = (d) => (d * Math.PI) / 180;
    const dLat = rad(lat2 - lat1), dLng = rad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }

  // Checks if a coordinate is inside a polygon ring
  function inRing(lng, lat, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
      if ((yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  // Checks if a coordinate is inside a polygon and outside its holes
  function inPolygon(lng, lat, poly) { // poly = [outerRing, ...holes]
    if (!inRing(lng, lat, poly[0])) return false;
    for (let k = 1; k < poly.length; k++) if (inRing(lng, lat, poly[k])) return false;
    return true;
  }

  // Checks whether a vehicle is inside a geofence
  function insideFence(g, lat, lng) {
    if (g.type === 'circle') return haversine(lat, lng, g.data.center[0], g.data.center[1]) <= g.data.radius;
    const d = g.data;
    if (d.type === 'Polygon') return inPolygon(lng, lat, d.coordinates);
    if (d.type === 'MultiPolygon') return d.coordinates.some((p) => inPolygon(lng, lat, p));
    return false;
  }

  // ---------- Formatting information ----------

  // Shows how long ago a GPS position was received
  function ago(iso) {
    const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
    if (s < 60) return s + 's ago';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return Math.round(s / 86400) + ' d ago';
  }

  // Formats GPS coordinates and dates
  const coordText = (lat, lng) => 'Lat ' + lat.toFixed(5) + ', Lng ' + lng.toFixed(5);
  const fmtTime = (iso) => new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });

  // Gets the beginning of the current day
  const midnightISO = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.toISOString(); };

  // ---------- Vehicle status ----------

  // Checks whether vehicles are inside or outside selected geofences
  function statusOf(v) {
    if (!v.latest) return { cls: 'none', text: v.error || 'No position received yet', outside: false };
    const { lat, lng, time } = v.latest;
    const stale = !time || Date.now() - new Date(time).getTime() > STALE_MS;
    const active = selected();
    const hits = active.filter((g) => insideFence(g, lat, lng));
    const outside = active.length > 0 && hits.length === 0;
    let text, cls;
    if (!active.length) { text = 'No geofence selected'; cls = 'none'; }
    else if (hits.length) { text = 'Inside: ' + hits.map((g) => g.name).join(', '); cls = 'in'; }
    else { text = 'Outside selected geofences'; cls = 'out'; }
    if (stale) return { cls: 'stale', text: 'Last known: ' + text, outside };
    return { cls, text, outside };
  }

  // ---------- Map initialization ----------

  // Creates the map and its different layers
  function initMap() {
    map = L.map('map').setView([-1.286, 36.817], 11); // Nairobi
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; OpenStreetMap contributors',
    }).addTo(map);
    fenceLayer = L.featureGroup().addTo(map);
    traceLayer = L.featureGroup().addTo(map);
    crossLayer = L.featureGroup().addTo(map);
    vehicleLayer = L.featureGroup().addTo(map);
  }

  // Geofence boundary style
  const FENCE_STYLE = { color: '#4a6fb0', weight: 2, fillOpacity: 0.15 };

  // Displays selected geofences on the map
  function drawFenceLayers() {
    fenceLayer.clearLayers();
    selected().forEach((g) => {
      const layer = g.type === 'circle'
        ? L.circle(g.data.center, { ...FENCE_STYLE, radius: g.data.radius })
        : L.geoJSON(g.data, { style: FENCE_STYLE });
      layer.bindTooltip(g.name, { sticky: true });
      layer.addTo(fenceLayer);
    });
  }

  // Updates the number of selected geofences
  function updateFenceCount() {
    $('fence-count').textContent = fences.length ? selected().length + ' of ' + fences.length + ' selected' : '';
  }

  // Updates the map and event list when geofence selection changes
  function onSelectionChange() {
    drawFenceLayers();
    drawVehicles();
    renderEvents();
    drawCrossings();
    updateFenceCount();
  }

  // Creates the list of geofences with selection checkboxes
  function renderFenceList() {
    const ul = $('fence-list');
    ul.replaceChildren();
    fences.forEach((g) => {
      const li = document.createElement('li');
      const label = document.createElement('label');
      label.className = 'fitem';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !hidden.has(g.id);
      cb.onchange = () => {
        if (cb.checked) hidden.delete(g.id); else hidden.add(g.id);
        saveHidden();
        onSelectionChange();
      };
      const name = document.createElement('span'); name.className = 'fname'; name.textContent = g.name;
      const type = document.createElement('small'); type.textContent = g.type;
      label.append(cb, name, type);
      li.appendChild(label);
      ul.appendChild(li);
    });
    $('no-fences').hidden = fences.length > 0;
    $('fence-tools').hidden = fences.length === 0;
    updateFenceCount();
  }

  // ---------- Vehicle movement paths ----------

  // Loads today's vehicle movement paths
  async function loadTrace() {
    try {
      const data = await api('/api/trace?since=' + encodeURIComponent(midnightISO()));
      traceDay = new Date().toDateString();
      traceLayer.clearLayers();
      traces.clear();
      Object.keys(data).forEach((id) => {
        const pts = data[id];
        const line = L.polyline(pts.map((p) => [p[0], p[1]]), TRACE_STYLE).addTo(traceLayer);
        traces.set(Number(id), { line, last: pts.length ? pts[pts.length - 1][2] : '' });
      });
    } catch (e) { /* the path is optional; the map still works without it */ }
  }

  // Adds the latest GPS position to the vehicle path
  function extendTrace(v) {
    if (!v.latest || !v.latest.time) return;
    let t = traces.get(v.id);
    if (!t) { t = { line: L.polyline([], TRACE_STYLE).addTo(traceLayer), last: '' }; traces.set(v.id, t); }
    if (v.latest.time <= t.last) return;
    t.line.addLatLng([v.latest.lat, v.latest.lng]);
    t.last = v.latest.time;
  }

  // ---------- Geofence entry and exit events ----------

  // Gets events belonging to visible geofences
  const visibleEvents = () => events.filter((e) => !hidden.has(e.geofence_id));

  // Displays whether a vehicle entered or exited a geofence
  function eventLabel(e) { return (e.event === 'exit' ? 'Exited ' : 'Entered ') + e.geofence_name; }

  // Displays the geofence crossing event list
  function renderEvents() {
    const ul = $('event-list');
    ul.replaceChildren();
    const list = visibleEvents();
    $('no-events').hidden = list.length > 0;
    list.forEach((e) => {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'eitem ' + e.event;
      const head = document.createElement('div'); head.className = 'ehead'; head.textContent = eventLabel(e);
      const meta = document.createElement('div'); meta.className = 'emeta'; meta.textContent = e.plate + ' · ' + fmtTime(e.occurred_at);
      const coords = document.createElement('div'); coords.className = 'ecoords'; coords.textContent = coordText(e.lat, e.lng);
      btn.append(head, meta, coords);
      btn.onclick = () => map.flyTo([e.lat, e.lng], Math.max(map.getZoom(), 16));
      li.appendChild(btn);
      ul.appendChild(li);
    });
  }

  // Displays event details when a crossing marker is clicked
  function eventPopup(e) {
    const box = document.createElement('div');
    const add = (cls, text) => { const d = document.createElement('div'); d.className = cls; d.textContent = text; box.appendChild(d); };
    add('popup-title', eventLabel(e));
    add('popup-line', e.vehicle_name + ' (' + e.plate + ')');
    add('popup-line', fmtTime(e.occurred_at));
    add('popup-line', coordText(e.lat, e.lng));
    return box;
  }

  // Displays today's entry and exit points on the map
  function drawCrossings() {
    crossLayer.clearLayers();
    const start = midnightISO();
    visibleEvents().filter((e) => e.occurred_at >= start).forEach((e) => {
      L.circleMarker([e.lat, e.lng], {
        radius: 8, color: '#fff', weight: 2, fillOpacity: 1,
        fillColor: e.event === 'exit' ? '#d93025' : '#1f9d55',
      }).bindPopup(eventPopup(e)).addTo(crossLayer);
    });
  }

  // Loads geofence entry and exit events
  async function loadEvents() {
    try {
      events = await api('/api/events?limit=100');
      const sig = events.length + ':' + (events[0] ? events[0].id : 0);
      if (sig !== eventsSig) { eventsSig = sig; renderEvents(); drawCrossings(); }
    } catch (e) { /* the log is optional */ }
  }

  // ---------- Vehicle markers ----------

  // Creates vehicle markers showing registration numbers
  function pinIcon(plate, cls) {
    const wrap = document.createElement('div');
    wrap.className = 'pin ' + cls;
    const label = document.createElement('span');
    label.textContent = plate;
    wrap.appendChild(label);
    return L.divIcon({ className: 'pin-wrap', html: wrap, iconSize: [0, 0], iconAnchor: [0, 0] });
  }

  // Displays vehicle information when a marker is clicked
  function popupFor(v, st) {
    const box = document.createElement('div');
    const add = (cls, text) => { const d = document.createElement('div'); d.className = cls; d.textContent = text; box.appendChild(d); };
    add('popup-title', v.name + ' (' + v.plate + ')');
    add('popup-line', st.text);
    if (v.latest) {
      add('popup-line', coordText(v.latest.lat, v.latest.lng));
      if (typeof v.latest.speed === 'number') add('popup-line', 'Speed: ' + v.latest.speed);
      if (typeof v.latest.satellites === 'number') add('popup-line', 'Satellites: ' + v.latest.satellites);
      if (v.latest.time) add('popup-line', 'Updated ' + ago(v.latest.time));
    }
    return box;
  }

  // ---------- Outside-geofence alerts ----------

  // Displays an alert when vehicles are outside selected geofences
  function updateAlert(outList) {
    const strip = $('alert-strip');
    const wasShown = !strip.hidden;
    if (!outList.length) {
      strip.hidden = true;
    } else {
      strip.hidden = false;
      const first = outList[0];
      const when = first.latest && first.latest.time ? ' · last position ' + new Date(first.latest.time).toLocaleTimeString() : '';
      $('alert-text').textContent = outList.length === 1
        ? '⚠ ALERT: ' + first.plate + ' (' + first.name + ') is outside the selected geofences' + when
        : '⚠ ALERT: ' + outList.length + ' vehicles are outside the selected geofences: ' + outList.map((v) => v.plate).join(', ');
      alertTarget = first.id;
    }
    if (wasShown !== !strip.hidden) setTimeout(() => map.invalidateSize(), 0); // map height changed
  }

  // ---------- Updating vehicle information ----------

  // Updates vehicle positions, status and vehicle list
  function drawVehicles() {
    const seen = new Set();
    const list = $('vehicle-list');
    list.replaceChildren();
    let inCount = 0, outCount = 0;
    const outList = [];

    vehicles.forEach((v) => {
      const st = statusOf(v);
      if (st.cls === 'in') inCount++;
      if (st.cls === 'out') outCount++;
      if (st.outside) outList.push(v);

      // Updates vehicle markers using the latest GPS coordinates
      if (v.latest) {
        seen.add(v.id);
        let m = markers.get(v.id);
        const pos = [v.latest.lat, v.latest.lng];
        if (!m) { m = L.marker(pos).addTo(vehicleLayer); markers.set(v.id, m); }
        m.setLatLng(pos);
        m.setIcon(pinIcon(v.plate, st.cls));
        m.bindPopup(popupFor(v, st));
      }

      // Displays vehicle names, registration numbers and status
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'vitem';
      if (v.id === focusId) btn.classList.add('focus');
      const dot = document.createElement('i'); dot.className = 'dot ' + st.cls;
      const body = document.createElement('div');
      const head = document.createElement('div');
      const name = document.createElement('span'); name.className = 'vname'; name.textContent = v.name;
      const plate = document.createElement('span'); plate.className = 'vplate'; plate.textContent = v.plate;
      head.append(name, plate);
      const status = document.createElement('div'); status.className = 'vstatus'; status.textContent = st.text;
      body.append(head, status);
      if (v.latest) {
        const coords = document.createElement('div'); coords.className = 'vcoords';
        coords.textContent = coordText(v.latest.lat, v.latest.lng);
        body.appendChild(coords);
        if (v.latest.time) {
          const meta = document.createElement('div'); meta.className = 'vmeta'; meta.textContent = 'Updated ' + ago(v.latest.time);
          body.appendChild(meta);
        }
      }
      btn.append(dot, body);

      // Moves the map to the selected vehicle
      btn.onclick = () => {
        const m = markers.get(v.id);
        if (m) { map.flyTo(m.getLatLng(), Math.max(map.getZoom(), 15)); m.openPopup(); }
      };
      li.appendChild(btn);
      list.appendChild(li);
    });

    // Removes markers for vehicles no longer displayed
    for (const [id, m] of markers) {
      if (!seen.has(id)) { vehicleLayer.removeLayer(m); markers.delete(id); }
    }

    // Updates alerts and vehicle counts
    updateAlert(outList);
    $('no-vehicles').hidden = vehicles.length > 0;
    $('summary').textContent = vehicles.length
      ? vehicles.length + (vehicles.length === 1 ? ' vehicle' : ' vehicles') + ' · ' + inCount + ' inside · ' + outCount + ' outside'
      : 'No vehicles added yet.';
  }

  // ---------- Map view ----------

  // Adjusts the map to show all visible features
  function fitAll() {
    const layers = [fenceLayer, vehicleLayer];
    if (map.hasLayer(traceLayer)) layers.push(traceLayer);
    const b = L.featureGroup(layers).getBounds();
    if (b.isValid()) map.fitBounds(b, { padding: [40, 40], maxZoom: 16 });
  }

  // ---------- Loading dashboard data ----------

  // Loads geofences from the backend
  async function loadFences() {
    try {
      fences = await api('/api/geofences');
      hidden = new Set([...hidden].filter((id) => fences.some((g) => g.id === id))); // forget deleted ones
      saveHidden();
      renderFenceList();
      drawFenceLayers();
    } catch (e) { setError(e.message); }
  }

  // Loads vehicle locations and updates the map
  async function loadVehicles() {
    try {
      vehicles = await api('/api/vehicles/locations');
      vehicles.forEach(extendTrace);
      drawVehicles();
      setError('');
      $('updated').textContent = 'Updated ' + new Date().toLocaleTimeString();
      if (firstFit) {
        firstFit = false;
        const m = focusId && markers.get(focusId);
        if (m) { map.setView(m.getLatLng(), 16); m.openPopup(); } else fitAll();
      }
    } catch (e) { setError(e.message); }
  }

  // Refreshes vehicle locations and events automatically
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (!document.hidden) {
        if (traceDay !== new Date().toDateString()) await loadTrace(); // a new day started
        await Promise.all([loadVehicles(), loadEvents()]);
      }
      schedule();
    }, POLL_MS);
  }

  // ---------- Dashboard controls ----------

  // Refreshes all dashboard information
  $('refresh').onclick = async () => { await loadFences(); await loadTrace(); await loadEvents(); await loadVehicles(); };

  // Fits the map to all visible features
  $('fit').onclick = fitAll;

  // Selects all geofences
  $('fences-all').onclick = () => { hidden.clear(); saveHidden(); renderFenceList(); onSelectionChange(); };

  // Deselects all geofences
  $('fences-none').onclick = () => { fences.forEach((g) => hidden.add(g.id)); saveHidden(); renderFenceList(); onSelectionChange(); };

  // Shows or hides vehicle movement paths
  $('show-path').onchange = (e) => { if (e.target.checked) map.addLayer(traceLayer); else map.removeLayer(traceLayer); };

  // Shows or hides geofence crossing points
  $('show-cross').onchange = (e) => { if (e.target.checked) map.addLayer(crossLayer); else map.removeLayer(crossLayer); };

  // Moves the map to the vehicle involved in an alert
  $('alert-go').onclick = () => {
    const m = markers.get(alertTarget);
    if (m) { map.flyTo(m.getLatLng(), Math.max(map.getZoom(), 16)); m.openPopup(); }
  };

  // Refreshes vehicle information when returning to the dashboard tab
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { loadVehicles(); loadEvents(); } });

  // ---------- Starting the dashboard ----------

  // Initializes the map and loads dashboard information
  initMap();
  (async () => {
    await loadFences();
    await loadTrace();
    await loadEvents();
    await loadVehicles();
    schedule();
  })();
})();
