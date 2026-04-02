'use strict';
require('dotenv').config();

const express    = require('express');
const http       = require('http');
const { Server } = require('socket.io');
const { io: ioc } = require('socket.io-client');
const path       = require('path');

// Node 18+ native fetch — no third-party HTTP client needed
if (typeof fetch === 'undefined') {
  throw new Error('Node.js 18+ is required (built-in fetch). Run: node --version');
}

// ─── Config ──────────────────────────────────────────────────────────────────
const PORT        = parseInt(process.env.PORT || '3000', 10);
const API_TOKEN   = process.env.API_TOKEN || '';
const BM_LH_URL   = process.env.BM_LH_URL  || 'https://api.brandmeister.network';
const BM_LH_PATH  = process.env.BM_LH_PATH || '/lh/socket.io';
const BM_API_BASE = 'https://api.brandmeister.network/v2';

// ─── Express + HTTP server ────────────────────────────────────────────────────
const app    = express();
const server = http.createServer(app);
const io     = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

// ─── BrandMeister REST helpers ───────────────────────────────────────────────
const BM_HEADERS = {
  'Accept': 'application/json',
  ...(API_TOKEN ? { 'Authorization': `Bearer ${API_TOKEN}` } : {}),
};

async function bmFetch(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(url, { headers: BM_HEADERS, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    return res.json();
  } finally {
    clearTimeout(timer);
  }
}

// ─── REST proxy routes ────────────────────────────────────────────────────────

// Callsign / DMR-ID autocomplete
app.get('/api/search', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.json([]);
  try {
    const data = await bmFetch(`${BM_API_BASE}/device/autocomplete/${encodeURIComponent(q)}`);
    res.json(Array.isArray(data) ? data : (data ? [data] : []));
  } catch (err) {
    console.error('[API] search error:', err.message);
    res.status(502).json({ error: err.message });
  }
});

// Repeater detail
app.get('/api/repeater/:id', async (req, res) => {
  try {
    const data = await bmFetch(`${BM_API_BASE}/device/${encodeURIComponent(req.params.id)}`);
    res.json(data);
  } catch (err) {
    console.error('[API] repeater error:', err.message);
    res.status(502).json({ error: err.message });
  }
});

// Last heard: served from server-side ring buffer populated by BM LH stream
// (no working REST endpoint exists — data accumulates as calls come in)
app.get('/api/lastheard/:id', (req, res) => {
  const id = String(req.params.id);
  const rows = lhBuffer.get(id) || [];
  res.json([...rows].reverse()); // newest first
});

// DMR-ID user / registry lookup — normalises field names across endpoints
app.get('/api/user/:id', async (req, res) => {
  const raw = req.params.id;
  if (!/^\d{5,10}$/.test(raw)) return res.json({});
  const id = encodeURIComponent(raw);
  try {
    const data = await bmFetch(`${BM_API_BASE}/registry/${id}`);
    // Registry returns {ID, Call, Name, SSID, Symbol, Text}
    res.json({ callsign: data.Call || '', name: data.Name || data.Text || '', id: data.ID || raw });
  } catch {
    res.json({});
  }
});

// Batch DMR-ID → {callsign, name} lookup (max 30 IDs, numeric only)
app.get('/api/users', async (req, res) => {
  const raw = (req.query.ids || '').trim();
  if (!raw) return res.json({});
  const ids = [...new Set(
    raw.split(',').map(s => s.trim()).filter(s => /^\d{5,10}$/.test(s))
  )].slice(0, 30);
  if (!ids.length) return res.json({});

  const results = await Promise.allSettled(
    ids.map(id => bmFetch(`${BM_API_BASE}/registry/${encodeURIComponent(id)}`))
  );
  const out = {};
  results.forEach((r, i) => {
    if (r.status === 'fulfilled' && r.value && r.value.Call) {
      out[ids[i]] = { callsign: r.value.Call, name: r.value.Name || r.value.Text || '' };
    }
  });
  res.json(out);
});

// Talkgroup name lookup — fallback when BM stream doesn't include DestinationName
app.get('/api/talkgroup/:id', async (req, res) => {
  const raw = req.params.id;
  if (!/^\d{1,9}$/.test(raw)) return res.json({});
  try {
    const data = await bmFetch(`${BM_API_BASE}/talkgroup/${encodeURIComponent(raw)}`);
    res.json({ id: raw, name: data.Name || data.name || '' });
  } catch {
    res.json({ id: raw, name: '' });
  }
});

// ─── BrandMeister Last Heard state ───────────────────────────────────────────
let bmConnected = false;

// Ring buffer: Map<contextId(string), Session-Stop events[]> — max 20 per repeater
const lhBuffer = new Map();
const LH_MAX = 20;
function lhBufferPush(contextId, event) {
  if (!lhBuffer.has(contextId)) lhBuffer.set(contextId, []);
  const arr = lhBuffer.get(contextId);
  arr.push(event);
  if (arr.length > LH_MAX) arr.shift();
}

// Map<socketId, dmrId(string)> — which repeater each browser client is watching
const watchMap = new Map();

// ─── BrandMeister Last Heard Socket.IO client ────────────────────────────────
// BrandMeister exposes a Socket.IO stream at /lh/socket.io (same technique as
// pyBMNotify / bmlh_to_mqtt). It emits 'mqtt' events; each has a 'payload'
// field that is a JSON string with call session data.
const bmClient = ioc(BM_LH_URL, {
  path                : BM_LH_PATH,
  transports          : ['websocket'],
  reconnectionDelay   : 5000,
  reconnectionDelayMax: 30000,
});

bmClient.on('connect', () => {
  bmConnected = true;
  console.log(`[BM-LH] Connected → ${BM_LH_URL}${BM_LH_PATH}`);
  io.emit('mqtt_status', { connected: true, reconnecting: false });
});

bmClient.on('disconnect', (reason) => {
  bmConnected = false;
  console.log('[BM-LH] Disconnected:', reason);
  io.emit('mqtt_status', { connected: false, reconnecting: true });
});

bmClient.on('connect_error', (err) => {
  bmConnected = false;
  console.error('[BM-LH] Connection error:', err.message);
  io.emit('mqtt_status', { connected: false, reconnecting: true });
});

// The event name on BrandMeister's LH stream is literally 'mqtt'
bmClient.on('mqtt', (data) => {
  let payload;
  try {
    payload = typeof data.payload === 'string' ? JSON.parse(data.payload) : data.payload;
  } catch { return; }

  if (!payload || !payload.ContextID) return;

  const contextId = String(payload.ContextID);

  // Buffer Session-Stop events for the lastheard REST endpoint
  if (payload.Event === 'Session-Stop' && payload.SourceID) {
    lhBufferPush(contextId, {
      DateTime     : Math.floor(Date.now() / 1000),
      Start        : payload.Start        || 0,
      SourceID     : payload.SourceID,
      SourceCall   : payload.SourceCall   || '',
      SourceName   : payload.SourceName   || '',
      DestinationID  : payload.DestinationID   || '',
      DestinationName: payload.DestinationName || '',
      CallType     : payload.GroupCall != null ? (payload.GroupCall ? 1 : 0)
                     : (payload.CallType != null ? Number(payload.CallType) : 1),
      Start        : payload.Start        || 0,
      Slot         : payload.Slot         || '',
      Duration     : payload.Duration     || (payload.Stop && payload.Start ? payload.Stop - payload.Start : 0),
    });
  }

  // Route to any browser tab watching this repeater
  io.to(`repeater:${contextId}`).emit('call_event', payload);
});

// ─── Socket.IO ────────────────────────────────────────────────────────────────
io.on('connection', (socket) => {
  console.log('[Socket] Connected:', socket.id);

  // Immediately tell the client the current BM-LH connection state
  socket.emit('mqtt_status', { connected: bmConnected, reconnecting: false });

  // Client wants to watch a repeater
  socket.on('watch', ({ dmrId }) => {
    const prev = watchMap.get(socket.id);
    if (prev) socket.leave(`repeater:${prev}`);
    watchMap.set(socket.id, String(dmrId));
    socket.join(`repeater:${dmrId}`);
    console.log(`[Socket] ${socket.id} watching repeater ${dmrId}`);
  });

  // Client stopped watching
  socket.on('unwatch', () => {
    const prev = watchMap.get(socket.id);
    if (prev) {
      socket.leave(`repeater:${prev}`);
      watchMap.delete(socket.id);
    }
  });

  socket.on('disconnect', () => {
    const prev = watchMap.get(socket.id);
    if (prev) socket.leave(`repeater:${prev}`);
    watchMap.delete(socket.id);
    console.log('[Socket] Disconnected:', socket.id);
  });
});

// ─── Start ────────────────────────────────────────────────────────────────────
server.listen(PORT, () => {
  console.log(`\n✅  BrandMeister Röle İzleyici → http://localhost:${PORT}\n`);
});
