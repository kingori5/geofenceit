const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');

const isProd = process.env.NODE_ENV === 'production';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.SESSION_SECRET) {
  console.warn('SESSION_SECRET not set: using a temporary one. Sessions reset on restart.');
}

// ---------- Database ----------
const db = new Database(path.join(__dirname, 'geofenceit.db'));
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS geofences (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS vehicles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    plate TEXT NOT NULL COLLATE NOCASE,
    api_key_enc TEXT NOT NULL,
    key_hint TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (user_id, plate)
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS positions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    vehicle_id INTEGER NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    speed REAL,
    recorded_at TEXT NOT NULL,
    UNIQUE (vehicle_id, recorded_at)
  );
  CREATE INDEX IF NOT EXISTS idx_positions_vehicle_time ON positions (vehicle_id, recorded_at);

  CREATE TABLE IF NOT EXISTS fence_state (
    vehicle_id INTEGER NOT NULL,
    geofence_id INTEGER NOT NULL,
    inside INTEGER NOT NULL,
    PRIMARY KEY (vehicle_id, geofence_id)
  );

  CREATE TABLE IF NOT EXISTS fence_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    vehicle_id INTEGER NOT NULL,
    geofence_id INTEGER NOT NULL,
    geofence_name TEXT NOT NULL,
    event TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    occurred_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_events_vehicle_time ON fence_events (vehicle_id, occurred_at);
`);

// ---------- API key encryption (AES-256-GCM) ----------
let ENC_KEY;
if (process.env.ENC_KEY) {
  ENC_KEY = crypto.createHash('sha256').update(process.env.ENC_KEY).digest();
} else {
  const keyFile = path.join(__dirname, '.enckey');
  if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  ENC_KEY = Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex');
  console.warn('ENC_KEY not set: using .enckey file. Set ENC_KEY on your host so keys survive redeploys.');
}
function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv);
  const enc = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString('base64')).join(':');
}
function decrypt(payload) {
  const [iv, tag, enc] = payload.split(':').map((s) => Buffer.from(s, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}

// ---------- App setup ----------
const app = express();
if (isProd) app.set('trust proxy', 1);

app.use(helmet({
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' }, // OpenStreetMap tiles need a referrer
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", 'https://cdnjs.cloudflare.com'],
      styleSrc: ["'self'", 'https://cdnjs.cloudflare.com'],
      fontSrc: ["'self'", 'https://cdnjs.cloudflare.com'],
      imgSrc: ["'self'", 'data:', 'https://cdnjs.cloudflare.com', 'https://tile.openstreetmap.org', 'https://*.tile.openstreetmap.org'],
      connectSrc: ["'self'"],
      upgradeInsecureRequests: isProd ? [] : null,
    },
  },
}));

app.use('/api/geofences', express.json({ limit: '5mb' })); // boundaries / GeoJSON can be large
app.use(express.json({ limit: '10kb' }));

app.use(session({
  name: 'geofenceit.sid',
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: isProd, maxAge: 1000 * 60 * 60 * 8 },
}));

app.use('/api', (req, res, next) => {
  if (req.method === 'POST' && !req.is('application/json')) {
    return res.status(415).json({ error: 'Unsupported request.' });
  }
  next();
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many attempts. Try again in 15 minutes.' },
});
const searchLimiter = rateLimit({
  windowMs: 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many searches. Wait a minute and try again.' },
});
const locationLimiter = rateLimit({
  windowMs: 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many requests. Wait a minute and try again.' },
});

function requireApi(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: 'Not signed in.' });
  next();
}

// ---------- Validation ----------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;

function passwordProblem(password) {
  if (typeof password !== 'string' || password.length < 8) return 'Password must be at least 8 characters.';
  if (password.length > 72) return 'Password must be 72 characters or fewer.';
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) return 'Password needs at least one letter and one number.';
  return null;
}

function startSession(req, res, userId, status = 200) {
  req.session.regenerate((err) => {
    if (err) return res.status(500).json({ error: 'Something went wrong. Try again.' });
    req.session.userId = userId;
    res.status(status).json({ ok: true });
  });
}

// ---------- Auth routes ----------
app.post('/api/register', authLimiter, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const username = String(req.body.username || '').trim();
  const password = req.body.password;

  if (!EMAIL_RE.test(email) || email.length > 254) return res.status(400).json({ error: 'Enter a valid email address.' });
  if (!USERNAME_RE.test(username)) return res.status(400).json({ error: 'Username must be 3-20 characters: letters, numbers or underscores.' });
  const problem = passwordProblem(password);
  if (problem) return res.status(400).json({ error: problem });

  try {
    const hash = await bcrypt.hash(password, 12);
    const info = db.prepare('INSERT INTO users (email, username, password_hash) VALUES (?, ?, ?)')
      .run(email, username, hash);
    startSession(req, res, info.lastInsertRowid, 201);
  } catch (e) {
    if (e.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return res.status(409).json({ error: 'That email or username is already registered.' });
    }
    console.error(e);
    res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
});

const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12);

app.post('/api/login', authLimiter, async (req, res) => {
  const identifier = String(req.body.identifier || '').trim();
  const password = String(req.body.password || '');
  const user = db.prepare('SELECT id, password_hash FROM users WHERE email = ? OR username = ?')
    .get(identifier, identifier);
  const ok = await bcrypt.compare(password, user ? user.password_hash : DUMMY_HASH);
  if (!user || !ok) return res.status(401).json({ error: 'Incorrect email, username or password.' });
  startSession(req, res, user.id);
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('geofenceit.sid');
    res.json({ ok: true });
  });
});

app.get('/api/me', requireApi, (req, res) => {
  const user = db.prepare('SELECT username, email FROM users WHERE id = ?').get(req.session.userId);
  if (!user) return res.status(401).json({ error: 'Not signed in.' });
  res.set('Cache-Control', 'no-store').json(user);
});

// ---------- Geofences ----------
const TYPES = ['circle', 'polygon', 'boundary', 'geojson'];

function validShape(type, d) {
  if (!d || typeof d !== 'object') return false;
  if (type === 'circle') {
    return Array.isArray(d.center) && d.center.length === 2 && d.center.every(Number.isFinite)
      && Math.abs(d.center[0]) <= 90 && Math.abs(d.center[1]) <= 180
      && Number.isFinite(d.radius) && d.radius > 0 && d.radius <= 1000000;
  }
  return (d.type === 'Polygon' || d.type === 'MultiPolygon') && Array.isArray(d.coordinates);
}

app.get('/api/geofences', requireApi, (req, res) => {
  const rows = db.prepare('SELECT id, name, type, data, created_at FROM geofences WHERE user_id = ? ORDER BY id DESC')
    .all(req.session.userId);
  res.set('Cache-Control', 'no-store').json(rows.map((r) => ({ ...r, data: JSON.parse(r.data) })));
});

app.post('/api/geofences', requireApi, (req, res) => {
  const name = String(req.body.name || '').trim();
  const { type, data } = req.body;
  if (!name || name.length > 60) return res.status(400).json({ error: 'Name must be 1-60 characters.' });
  if (!TYPES.includes(type) || !validShape(type, data)) return res.status(400).json({ error: 'That geofence shape is not valid.' });
  const info = db.prepare('INSERT INTO geofences (user_id, name, type, data) VALUES (?, ?, ?, ?)')
    .run(req.session.userId, name, type, JSON.stringify(data));
  fenceCache.delete(req.session.userId);
  res.status(201).json({ id: info.lastInsertRowid });
});

app.delete('/api/geofences/:id', requireApi, (req, res) => {
  const info = db.prepare('DELETE FROM geofences WHERE id = ? AND user_id = ?').run(req.params.id, req.session.userId);
  if (!info.changes) return res.status(404).json({ error: 'Geofence not found.' });
  db.prepare('DELETE FROM fence_state WHERE geofence_id = ?').run(req.params.id);
  fenceCache.delete(req.session.userId);
  res.json({ ok: true });
});

// Boundary search (OpenStreetMap / Nominatim), filtered by Kenya admin level
const LEVELS = { country: ['2'], county: ['4'], subcounty: ['6', '7'], ward: ['8'] };

app.get('/api/boundaries', requireApi, searchLimiter, async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 80);
  const levels = LEVELS[req.query.level];
  if (!q || !levels) return res.status(400).json({ error: 'Enter a name and choose a level.' });

  const url = 'https://nominatim.openstreetmap.org/search?' + new URLSearchParams({
    q, countrycodes: 'ke', format: 'jsonv2', polygon_geojson: '1', polygon_threshold: '0.0005',
    extratags: '1', limit: '20', 'accept-language': 'en',
  });
  try {
    // Nominatim requires an identifying User-Agent: put your email in the brackets
    const r = await fetch(url, { headers: { 'User-Agent': 'GeofenceIT/1.0 (elizachiru14@gmail.com)' } });
    if (!r.ok) throw new Error('Search service error');
    const results = (await r.json())
      .filter((x) => x.geojson && /Polygon/.test(x.geojson.type) && levels.includes(String(x.extratags && x.extratags.admin_level)))
      .slice(0, 8)
      .map((x) => ({ name: x.display_name, geometry: x.geojson }));
    res.json(results);
  } catch (e) {
    console.error(e);
    res.status(502).json({ error: 'Boundary search is unavailable right now. Try again shortly.' });
  }
});

// ---------- Vehicles ----------
const TRACKER_BASE = process.env.TRACKER_BASE || 'https://server-0bug.onrender.com';
const TRACKER_URL = TRACKER_BASE + '/api/location';
const PLATE_RE = /^[A-Za-z0-9 \-]{2,15}$/;

app.get('/api/vehicles', requireApi, (req, res) => {
  const rows = db.prepare('SELECT id, name, plate, key_hint, created_at FROM vehicles WHERE user_id = ? ORDER BY id DESC')
    .all(req.session.userId);
  res.set('Cache-Control', 'no-store').json(rows);
});

app.post('/api/vehicles', requireApi, (req, res) => {
  const name = String(req.body.name || '').trim();
  const plate = String(req.body.plate || '').trim().toUpperCase();
  const apiKey = String(req.body.apiKey || '').trim();

  if (!name || name.length > 40) return res.status(400).json({ error: 'Vehicle name must be 1-40 characters.' });
  if (!PLATE_RE.test(plate)) return res.status(400).json({ error: 'Plate number must be 2-15 characters: letters, numbers, spaces or dashes.' });
  if (apiKey.length < 8 || apiKey.length > 200 || /\s/.test(apiKey)) return res.status(400).json({ error: 'Enter a valid API key (no spaces).' });

  try {
    const info = db.prepare('INSERT INTO vehicles (user_id, name, plate, api_key_enc, key_hint) VALUES (?, ?, ?, ?, ?)')
      .run(req.session.userId, name, plate, encrypt(apiKey), apiKey.slice(-4));
    res.status(201).json({ id: info.lastInsertRowid });
  } catch (e) {
    if (e.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: 'You already added a vehicle with that plate number.' });
    console.error(e);
    res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
});

app.delete('/api/vehicles/:id', requireApi, (req, res) => {
  const info = db.prepare('DELETE FROM vehicles WHERE id = ? AND user_id = ?').run(req.params.id, req.session.userId);
  if (!info.changes) return res.status(404).json({ error: 'Vehicle not found.' });
  const vid = Number(req.params.id);
  db.prepare('DELETE FROM positions WHERE vehicle_id = ?').run(vid);
  db.prepare('DELETE FROM fence_state WHERE vehicle_id = ?').run(vid);
  db.prepare('DELETE FROM fence_events WHERE vehicle_id = ?').run(vid);
  seen.delete(vid); lastStored.delete(vid);
  res.json({ ok: true });
});

// Latest position for ALL of the user's vehicles in one request (used by the Home map)
app.get('/api/vehicles/locations', requireApi, locationLimiter, async (req, res) => {
  const rows = db.prepare('SELECT id, name, plate, api_key_enc FROM vehicles WHERE user_id = ? ORDER BY id DESC')
    .all(req.session.userId);
  const out = await Promise.all(rows.map(async (v) => {
    const base = { id: v.id, name: v.name, plate: v.plate };
    try {
      const r = await fetch(TRACKER_URL, {
        headers: { 'x-api-key': decrypt(v.api_key_enc) },
        signal: AbortSignal.timeout(20000),
      });
      if (r.status === 401 || r.status === 403) return { ...base, latest: null, error: 'Tracker rejected this API key.' };
      if (!r.ok) throw new Error('Tracker responded ' + r.status);
      const data = await r.json();
      return { ...base, latest: data.latest || null };
    } catch (e) {
      console.error('vehicle ' + v.id + ':', e.message);
      return { ...base, latest: null, error: 'Could not reach the tracker server.' };
    }
  }));
  res.set('Cache-Control', 'no-store').json(out);
});

// Fetch the live location for one vehicle using its stored API key
app.get('/api/vehicles/:id/location', requireApi, locationLimiter, async (req, res) => {
  const v = db.prepare('SELECT api_key_enc FROM vehicles WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.session.userId);
  if (!v) return res.status(404).json({ error: 'Vehicle not found.' });
  try {
    const r = await fetch(TRACKER_URL, {
      // If your tracker server expects a different format, change this line, e.g.
      // { Authorization: 'Bearer ' + decrypt(v.api_key_enc) }
      headers: { 'x-api-key': decrypt(v.api_key_enc) },
      signal: AbortSignal.timeout(20000), // Render free tier can be slow to wake
    });
    if (r.status === 401 || r.status === 403) return res.status(400).json({ error: 'The tracker server rejected this API key.' });
    if (!r.ok) throw new Error('Tracker responded ' + r.status);
    res.set('Cache-Control', 'no-store').json(await r.json());
  } catch (e) {
    console.error(e.message);
    res.status(502).json({ error: 'Could not reach the tracker server. Try again shortly.' });
  }
});

// ---------- Geometry (same maths as the Home page) ----------
function haversine(lat1, lng1, lat2, lng2) {
  const R = 6371000, rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1), dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
function inRing(lng, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
    if ((yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function inPolygon(lng, lat, poly) { // poly = [outerRing, ...holes]
  if (!inRing(lng, lat, poly[0])) return false;
  for (let k = 1; k < poly.length; k++) if (inRing(lng, lat, poly[k])) return false;
  return true;
}
function insideFence(g, lat, lng) {
  if (g.type === 'circle') return haversine(lat, lng, g.data.center[0], g.data.center[1]) <= g.data.radius;
  const d = g.data;
  if (d.type === 'Polygon') return inPolygon(lng, lat, d.coordinates);
  if (d.type === 'MultiPolygon') return d.coordinates.some((p) => inPolygon(lng, lat, p));
  return false;
}

// Parsed geofences per user (cleared whenever that user adds or deletes one)
const fenceCache = new Map();
function getFences(userId) {
  let list = fenceCache.get(userId);
  if (!list) {
    list = db.prepare('SELECT id, name, type, data FROM geofences WHERE user_id = ?').all(userId)
      .map((r) => { try { return { id: r.id, name: r.name, type: r.type, data: JSON.parse(r.data) }; } catch (e) { return null; } })
      .filter(Boolean);
    fenceCache.set(userId, list);
  }
  return list;
}

// ---------- Recording positions + geofence crossings ----------
const POLL_MS = Number(process.env.POLL_MS) || 10000;     // how often the server asks the tracker for new positions
const BACKFILL_GAP_MS = 120000;                            // if we missed more than this, pull the tracker's history
const MIN_MOVE_M = 5;                                      // only store a point if it moved this far...
const MAX_QUIET_MS = 60000;                                // ...or this long has passed
const RETENTION_DAYS = 30;                                 // positions older than this are deleted (crossings are kept)
const MAX_TRACE_POINTS = 5000;

const seen = new Map();       // vehicleId -> newest tracker timestamp already processed
const lastStored = new Map(); // vehicleId -> { lat, lng, t } of the newest stored position

const insertPos = db.prepare('INSERT OR IGNORE INTO positions (vehicle_id, lat, lng, speed, recorded_at) VALUES (?, ?, ?, ?, ?)');
const getState = db.prepare('SELECT inside FROM fence_state WHERE vehicle_id = ? AND geofence_id = ?');
const setState = db.prepare(`INSERT INTO fence_state (vehicle_id, geofence_id, inside) VALUES (?, ?, ?)
  ON CONFLICT(vehicle_id, geofence_id) DO UPDATE SET inside = excluded.inside`);
const addEvent = db.prepare(`INSERT INTO fence_events (vehicle_id, geofence_id, geofence_name, event, lat, lng, occurred_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)`);

function lastStoredFor(vehicleId) {
  let s = lastStored.get(vehicleId);
  if (s === undefined) {
    const r = db.prepare('SELECT lat, lng, recorded_at FROM positions WHERE vehicle_id = ? ORDER BY recorded_at DESC LIMIT 1').get(vehicleId);
    s = r ? { lat: r.lat, lng: r.lng, t: r.recorded_at } : null;
    lastStored.set(vehicleId, s);
  }
  return s;
}
const lastSeenTime = (vehicleId) => seen.get(vehicleId) || (lastStoredFor(vehicleId) ? lastStoredFor(vehicleId).t : '');

function shouldStore(vehicleId, p) {
  const s = lastStoredFor(vehicleId);
  if (!s) return true;
  if (Date.parse(p.time) - Date.parse(s.t) >= MAX_QUIET_MS) return true;
  return haversine(s.lat, s.lng, p.lat, p.lng) >= MIN_MOVE_M;
}

function cleanPoint(p) {
  if (!p || typeof p.lat !== 'number' || typeof p.lng !== 'number') return null;
  if (Math.abs(p.lat) > 90 || Math.abs(p.lng) > 180) return null;
  if (p.lat === 0 && p.lng === 0) return null;                 // no GPS fix yet
  const t = Date.parse(p.time);
  if (!Number.isFinite(t)) return null;
  return { lat: p.lat, lng: p.lng, speed: typeof p.speed === 'number' ? p.speed : null, time: new Date(t).toISOString() };
}

// Store points in time order and record every time a vehicle crosses a geofence
const ingest = db.transaction((v, points) => {
  const fences = getFences(v.user_id);
  for (const p of points) {
    let crossed = false;
    for (const g of fences) {
      const nowIn = insideFence(g, p.lat, p.lng) ? 1 : 0;
      const row = getState.get(v.id, g.id);
      if (!row) { setState.run(v.id, g.id, nowIn); continue; } // first sighting: remember it, no event
      if (row.inside !== nowIn) {
        setState.run(v.id, g.id, nowIn);
        addEvent.run(v.id, g.id, g.name, nowIn ? 'enter' : 'exit', p.lat, p.lng, p.time);
        crossed = true;
      }
    }
    if (crossed || shouldStore(v.id, p)) {
      insertPos.run(v.id, p.lat, p.lng, p.speed, p.time);
      lastStored.set(v.id, { lat: p.lat, lng: p.lng, t: p.time });
    }
    seen.set(v.id, p.time);
  }
});

async function trackerGet(pathname, key) {
  const r = await fetch(TRACKER_BASE + pathname, { headers: { 'x-api-key': key }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('tracker ' + pathname + ' responded ' + r.status);
  return r.json();
}

async function trackVehicle(v) {
  const key = decrypt(v.api_key_enc);
  const loc = await trackerGet('/api/location', key);
  const latest = cleanPoint(loc && loc.latest);
  if (!latest) return;
  const since = lastSeenTime(v.id);
  if (latest.time <= since) return; // nothing new

  let points = [latest];
  const gap = since ? Date.parse(latest.time) - Date.parse(since) : Infinity;
  if (gap > BACKFILL_GAP_MS) { // we were offline for a while: fill the gap from the tracker's history
    try {
      const hist = await trackerGet('/api/history', key);
      if (Array.isArray(hist)) {
        points = hist.map(cleanPoint).filter((p) => p && p.time > since);
        if (!points.some((p) => p.time === latest.time)) points.push(latest);
      }
    } catch (e) { console.error('history backfill failed:', e.message); }
  }
  points.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  ingest(v, points);
}

let polling = false;
async function pollOnce() {
  if (polling) return;
  polling = true;
  try {
    const rows = db.prepare('SELECT id, user_id, api_key_enc FROM vehicles').all();
    await Promise.all(rows.map((v) => trackVehicle(v).catch((e) => console.error('vehicle ' + v.id + ':', e.message))));
  } finally { polling = false; }
}

function prune() {
  const cutoff = new Date(Date.now() - RETENTION_DAYS * 86400000).toISOString();
  db.prepare('DELETE FROM positions WHERE recorded_at < ?').run(cutoff);
}

// Positions recorded since a given time, for drawing today's path
app.get('/api/trace', requireApi, (req, res) => {
  const t = Date.parse(String(req.query.since || ''));
  const since = new Date(Number.isFinite(t) ? t : Date.now() - 86400000).toISOString();
  const vehicles = db.prepare('SELECT id FROM vehicles WHERE user_id = ?').all(req.session.userId);
  const q = db.prepare('SELECT lat, lng, recorded_at FROM positions WHERE vehicle_id = ? AND recorded_at >= ? ORDER BY recorded_at LIMIT 50000');
  const out = {};
  for (const v of vehicles) {
    let rows = q.all(v.id, since);
    if (rows.length > MAX_TRACE_POINTS) {
      const step = Math.ceil(rows.length / MAX_TRACE_POINTS);
      rows = rows.filter((_, i) => i % step === 0 || i === rows.length - 1);
    }
    out[v.id] = rows.map((r) => [r.lat, r.lng, r.recorded_at]);
  }
  res.set('Cache-Control', 'no-store').json(out);
});

// Geofence enter/exit log (newest first)
app.get('/api/events', requireApi, (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
  const rows = db.prepare(`
    SELECT e.id, e.vehicle_id, v.name AS vehicle_name, v.plate, e.geofence_id, e.geofence_name,
           e.event, e.lat, e.lng, e.occurred_at
    FROM fence_events e JOIN vehicles v ON v.id = e.vehicle_id
    WHERE v.user_id = ?
    ORDER BY e.occurred_at DESC, e.id DESC LIMIT ?`).all(req.session.userId, limit);
  res.set('Cache-Control', 'no-store').json(rows);
});

// ---------- Protected pages ----------
function requireLogin(req, res, next) {
  if (req.session.userId) return next();
  res.redirect('/login.html?next=' + encodeURIComponent(req.originalUrl));
}

app.get('/geofence', requireLogin, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'views', 'geofence.html'));
});
app.get('/geofence.html', (req, res) => res.redirect('/geofence'));
app.get('/home.html', (req, res) => res.redirect('/home'));

app.get('/home', requireLogin, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'views', 'home.html'));
});

app.get('/vehicle', requireLogin, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'views', 'vehicle.html'));
});

// ---------- Public site ----------
app.get('/', (req, res) => res.redirect('about.html'));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`GeofenceIT running at http://localhost:${PORT}`);
  prune();
  setInterval(prune, 6 * 60 * 60 * 1000);
  setTimeout(pollOnce, 2000);
  setInterval(pollOnce, POLL_MS);
});