(function () {
  const $ = (id) => document.getElementById(id);
  const LABEL = { circle: 'Circle', polygon: 'Polygon', boundary: 'Boundary', geojson: 'GeoJSON' };
  let items = [], map, layer, mode = 'circle', shape = null, pts = [], readOnly = false;

  async function api(url, opts = {}) {
    const o = { method: opts.method || 'GET', headers: { 'Content-Type': 'application/json' } };
    if (o.method === 'POST') o.body = JSON.stringify(opts.body || {});
    const res = await fetch(url, o);
    if (res.status === 401) { location.href = '/login.html'; throw new Error('Not signed in.'); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Something went wrong. Try again.');
    return data;
  }

  // ---------- Profile + list ----------
  api('/api/me').then((u) => {
    $('username').textContent = u.username;
    $('email').textContent = u.email;
    $('avatar').textContent = u.username[0].toUpperCase();
  }).catch(() => {});

  $('logout').onclick = async () => {
    try { await api('/api/logout', { method: 'POST' }); } finally { location.href = '/login.html'; }
  };

  function td(tr, text, cls) {
    const c = document.createElement('td');
    c.textContent = text;
    if (cls) c.className = cls;
    tr.appendChild(c);
    return c;
  }

  function render() {
    const q = $('search').value.toLowerCase(), t = $('filter').value;
    const list = items.filter((g) => (!t || g.type === t) && g.name.toLowerCase().includes(q));
    const body = $('rows');
    body.replaceChildren();
    list.forEach((g) => {
      const tr = document.createElement('tr');
      td(tr, g.name, 'name');
      td(tr, LABEL[g.type] || g.type);
      td(tr, new Date(g.created_at.replace(' ', 'T') + 'Z').toLocaleDateString());
      const act = td(tr, '', 'act');
      const view = document.createElement('button'); view.textContent = 'View'; view.onclick = () => openView(g);
      const del = document.createElement('button'); del.textContent = 'Delete'; del.className = 'del'; del.onclick = () => remove(g);
      act.append(view, del);
      body.appendChild(tr);
    });
    $('count').textContent = items.length + (items.length === 1 ? ' geofence' : ' geofences');
    $('empty').hidden = list.length > 0;
    $('empty').textContent = items.length ? 'No geofences match your search.' : 'No geofences yet. Click Create geofence to add your first one.';
  }

  async function load() {
    try { items = await api('/api/geofences'); render(); } catch (e) { $('empty').hidden = false; $('empty').textContent = e.message; }
  }

  async function remove(g) {
    if (!confirm('Delete "' + g.name + '"? This cannot be undone.')) return;
    try { await api('/api/geofences/' + g.id, { method: 'DELETE' }); await load(); } catch (e) { alert(e.message); }
  }

  $('search').oninput = render;
  $('filter').onchange = render;

  // ---------- Map ----------
  function ensureMap() {
    if (map) return;
    map = L.map('map').setView([-1.286, 36.817], 11); // Nairobi
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }).addTo(map);
    layer = L.featureGroup().addTo(map);
    map.on('click', (e) => {
      if (readOnly) return;
      const p = [e.latlng.lat, e.latlng.lng];
      if (mode === 'circle') shape = { center: p, radius: rad() };
      else if (mode === 'polygon') pts.push(p);
      else return;
      draw();
    });
  }

  const STYLE = { color: '#4a6fb0', weight: 2, fillOpacity: 0.2 };

  function draw() {
    layer.clearLayers();
    if (mode === 'circle' && shape) {
      L.circle(shape.center, { ...STYLE, radius: shape.radius }).addTo(layer);
      L.circleMarker(shape.center, { radius: 4, color: '#4a6fb0' }).addTo(layer);
    } else if (mode === 'polygon') {
      pts.forEach((p) => L.circleMarker(p, { radius: 4, color: '#4a6fb0' }).addTo(layer));
      if (pts.length >= 3) L.polygon(pts, STYLE).addTo(layer);
      else if (pts.length === 2) L.polyline(pts, STYLE).addTo(layer);
    } else if (shape && shape.type) {
      L.geoJSON(shape, { style: STYLE }).addTo(layer);
    }
  }

  const rad = () => (+$('radius').value || 0) * (+$('unit').value);
  const fail = (msg) => { $('m-error').textContent = msg; $('m-error').hidden = !msg; };

  // ---------- Modal ----------
  function setMode(m) {
    mode = m; shape = null; pts = []; fail('');
    document.querySelectorAll('[data-m]').forEach((b) => b.setAttribute('aria-selected', b.dataset.m === m));
    document.querySelectorAll('[data-pane]').forEach((p) => { p.hidden = p.dataset.pane !== m; });
    layer.clearLayers();
  }

  function openModal(ro) {
    readOnly = ro;
    $('controls').hidden = ro;
    $('modal').hidden = false;
    ensureMap();
    setTimeout(() => map.invalidateSize(), 50);
  }

  $('new').onclick = () => {
    openModal(false);
    $('m-title').textContent = 'Create geofence';
    $('g-name').value = ''; $('gtext').value = ''; $('bq').value = ''; $('results').replaceChildren();
    setMode('circle');
  };

  function openView(g) {
    openModal(true);
    $('m-title').textContent = g.name;
    layer.clearLayers();
    if (g.type === 'circle') L.circle(g.data.center, { ...STYLE, radius: g.data.radius }).addTo(layer);
    else L.geoJSON(g.data, { style: STYLE }).addTo(layer);
    setTimeout(() => { map.invalidateSize(); map.fitBounds(layer.getBounds(), { padding: [30, 30] }); }, 80);
  }

  const closeModal = () => { $('modal').hidden = true; };
  $('close').onclick = closeModal;
  $('modal').addEventListener('mousedown', (e) => { if (e.target === $('modal')) closeModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('modal').hidden) closeModal(); });
  document.querySelectorAll('[data-m]').forEach((b) => { b.onclick = () => setMode(b.dataset.m); });

  // Circle
  const refreshCircle = () => { if (mode === 'circle' && shape) { shape.radius = rad(); draw(); } };
  $('radius').oninput = refreshCircle;
  $('unit').onchange = refreshCircle;

  // Polygon
  $('undo').onclick = () => { pts.pop(); draw(); };
  $('clear').onclick = () => { pts = []; draw(); };

  // Boundary
  async function searchBoundary() {
    const ul = $('results');
    ul.replaceChildren(); fail('');
    try {
      const found = await api('/api/boundaries?' + new URLSearchParams({ q: $('bq').value, level: $('level').value }));
      if (!found.length) return fail('No match at this level. Check the spelling, or try a different level.');
      found.forEach((b) => {
        const li = document.createElement('li');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = b.name;
        btn.onclick = () => {
          shape = b.geometry;
          if (!$('g-name').value) $('g-name').value = b.name.split(',')[0];
          draw();
          map.fitBounds(layer.getBounds(), { padding: [30, 30] });
        };
        li.appendChild(btn);
        ul.appendChild(li);
      });
    } catch (e) { fail(e.message); }
  }
  $('bsearch').onclick = searchBoundary;
  $('bq').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); searchBoundary(); } });

  // GeoJSON
  function toGeometry(gj) {
    const polys = [];
    (function walk(o) {
      if (!o) return;
      if (o.type === 'FeatureCollection') (o.features || []).forEach(walk);
      else if (o.type === 'Feature') walk(o.geometry);
      else if (o.type === 'GeometryCollection') (o.geometries || []).forEach(walk);
      else if (o.type === 'Polygon') polys.push(o.coordinates);
      else if (o.type === 'MultiPolygon') (o.coordinates || []).forEach((c) => polys.push(c));
    })(gj);
    if (!polys.length) throw new Error('No Polygon or MultiPolygon found in this GeoJSON.');
    const ok = polys.every((p) => Array.isArray(p) && p.every((ring) => Array.isArray(ring) && ring.length >= 4
      && ring.every((c) => Array.isArray(c) && Math.abs(c[0]) <= 180 && Math.abs(c[1]) <= 90)));
    if (!ok) throw new Error('Coordinates must be [longitude, latitude] in WGS84 (EPSG:4326).');
    return polys.length === 1 ? { type: 'Polygon', coordinates: polys[0] } : { type: 'MultiPolygon', coordinates: polys };
  }

  function previewGeoJSON() {
    fail('');
    try {
      shape = toGeometry(JSON.parse($('gtext').value));
      draw();
      map.fitBounds(layer.getBounds(), { padding: [30, 30] });
    } catch (e) {
      shape = null; layer.clearLayers();
      fail(e instanceof SyntaxError ? 'That is not valid JSON.' : e.message);
    }
  }
  $('gpreview').onclick = previewGeoJSON;
  $('gfile').onchange = async (e) => {
    const f = e.target.files[0];
    if (f) { $('gtext').value = await f.text(); previewGeoJSON(); }
  };

  // Save
  $('save').onclick = async () => {
    fail('');
    try {
      const name = $('g-name').value.trim();
      if (!name) throw new Error('Enter a name for the geofence.');
      let data;
      if (mode === 'circle') {
        if (!shape) throw new Error('Click the map to place the centre.');
        const r = rad();
        if (!(r > 0)) throw new Error('Enter a radius greater than 0.');
        data = { center: shape.center, radius: r };
      } else if (mode === 'polygon') {
        if (pts.length < 3) throw new Error('Add at least 3 points on the map.');
        const ring = pts.map((p) => [p[1], p[0]]);
        ring.push(ring[0]);
        data = { type: 'Polygon', coordinates: [ring] };
      } else {
        if (!shape) throw new Error(mode === 'boundary' ? 'Search for a boundary and choose one.' : 'Preview a valid GeoJSON first.');
        data = shape;
      }
      await api('/api/geofences', { method: 'POST', body: { name, type: mode, data } });
      closeModal();
      await load();
    } catch (e) { fail(e.message); }
  };

  load();
})();