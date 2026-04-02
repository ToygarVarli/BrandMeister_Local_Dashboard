'use strict';

// ─── Socket.IO connection ─────────────────────────────────────────────────────
const socket = io({ transports: ['websocket', 'polling'] });

// ─── State ────────────────────────────────────────────────────────────────────
let watchedId      = null;   // currently watched repeater DMR ID (string)
let callActive     = false;
let timerInterval  = null;
let timerSeconds   = 0;
let pollingTimer   = null;
let mqttOnline     = false;
let acIndex        = -1;     // autocomplete keyboard cursor
// DMR-ID → {callsign, name} in-memory cache (survives page session)
const dmrCache = new Map();
// Talkgroup ID → {name} cache
const tgCache  = new Map();
// Deduplication set for last-heard rows — prevents same call being added
// both by live Session-Stop and by the polling refresh
const lhSeenSet = new Set();

// Normalise BM call type: BM sends GroupCall (1=group,0=private) OR CallType
function resolveCallType(payload) {
  if (payload.GroupCall != null) return payload.GroupCall ? 1 : 0;
  if (payload.CallType  != null) return Number(payload.CallType);
  return 1; // default to group
}
// Info about the currently active call (populated by showActiveCall)
let activeCallInfo = null;
// ─── DOM refs ─────────────────────────────────────────────────────────────────
const searchInput   = document.getElementById('search-input');
const acList        = document.getElementById('autocomplete-list');
const mqttBadge     = document.getElementById('mqtt-badge');
const mqttDot       = mqttBadge.querySelector('.badge-dot');
const mqttLabel     = mqttBadge.querySelector('.badge-label');

const repeaterCard  = document.getElementById('repeater-card');
const activeCard    = document.getElementById('active-card');
const idleCard      = document.getElementById('idle-card');
const lhCard        = document.getElementById('lastheard-card');
const lhTbody       = document.getElementById('lh-tbody');
const lhClearBtn    = document.getElementById('lh-clear-btn');

// Active call fields
const activeCallsign  = document.getElementById('active-callsign');
const activeFlag      = document.getElementById('active-flag');
const activeName      = document.getElementById('active-name');
const activeLocation  = document.getElementById('active-location');
const activeTarget    = document.getElementById('active-target');
const activeModeBadge = document.getElementById('active-mode-badge');
const activeCallTypeEl = document.getElementById('active-call-type');
const activeTimerEl   = document.getElementById('active-timer');
const statDuration    = document.getElementById('stat-duration');
const statRssi        = document.getElementById('stat-rssi');
const statLoss        = document.getElementById('stat-loss');
const statBer         = document.getElementById('stat-ber');

// Repeater info fields
const riId    = document.getElementById('ri-id');
const riCity  = document.getElementById('ri-city');
const riCntry = document.getElementById('ri-country');
const riHw    = document.getElementById('ri-hw');
const riFw    = document.getElementById('ri-fw');
const riState = document.getElementById('ri-state');
const riTx    = document.getElementById('ri-tx');
const riRx    = document.getElementById('ri-rx');
const riShift = document.getElementById('ri-shift');
const riCc    = document.getElementById('ri-cc');
const riAntM  = document.getElementById('ri-ant-m');
const repCallsign = document.getElementById('repeater-callsign');
const repStatDot  = document.getElementById('repeater-status-dot');
const idleMsg     = document.getElementById('idle-msg');

// ─── Helpers ──────────────────────────────────────────────────────────────────
function fmt(val, fallback = '—') {
  if (val === null || val === undefined || val === '' || val === 0) return fallback;
  return val;
}

function fmtFreq(mhz) {
  if (!mhz) return '—';
  return parseFloat(mhz).toFixed(4) + ' MHz';
}

function fmtSeconds(s) {
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${String(sec).padStart(2, '0')}`;
}

function relTime(unixTs) {
  if (!unixTs) return '—';
  const d = new Date(unixTs * 1000);
  return d.toLocaleTimeString('tr-TR');
}

function showSnack(msg, duration = 3000) {
  const el = document.getElementById('snackbar');
  el.textContent = msg;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), duration);
}

// Approximate country → flag emoji via ISO alpha-2
function countryFlag(code) {
  if (!code || code.length !== 2) return '🏳';
  const offset = 127397; // Unicode regional indicator offset
  return [...code.toUpperCase()].map(c => String.fromCodePoint(c.charCodeAt(0) + offset)).join('');
}

// ─── MQTT badge ───────────────────────────────────────────────────────────────
function setMqttBadge(state) {
  mqttBadge.className = 'badge';
  switch (state) {
    case 'online':
      mqttBadge.classList.add('badge-online');
      mqttLabel.textContent = 'MQTT Canlı';
      break;
    case 'reconnecting':
      mqttBadge.classList.add('badge-reconnecting');
      mqttLabel.textContent = 'Yeniden Bağlanıyor…';
      break;
    case 'polling':
      mqttBadge.classList.add('badge-polling');
      mqttLabel.textContent = 'Polling Modu';
      break;
    default:
      mqttBadge.classList.add('badge-offline');
      mqttLabel.textContent = 'Bağlantı Yok';
  }
}

socket.on('mqtt_status', ({ connected, reconnecting }) => {
  mqttOnline = connected;
  if (connected) {
    setMqttBadge('online');
    stopPolling();
  } else if (reconnecting) {
    setMqttBadge('reconnecting');
  } else {
    setMqttBadge('offline');
    if (watchedId) startPolling();
  }
});

// ─── Search / Autocomplete ────────────────────────────────────────────────────
let searchDebounce = null;

searchInput.addEventListener('input', () => {
  clearTimeout(searchDebounce);
  const q = searchInput.value.trim();
  if (!q) { hideAc(); return; }
  searchDebounce = setTimeout(() => fetchAutocomplete(q), 280);
});

searchInput.addEventListener('keydown', (e) => {
  const items = acList.querySelectorAll('li');
  if (!items.length) return;
  if (e.key === 'ArrowDown')  { e.preventDefault(); setAcActive(acIndex + 1, items); }
  if (e.key === 'ArrowUp')    { e.preventDefault(); setAcActive(acIndex - 1, items); }
  if (e.key === 'Enter') {
    e.preventDefault();
    if (acIndex >= 0 && items[acIndex]) items[acIndex].click();
  }
  if (e.key === 'Escape') hideAc();
});

document.addEventListener('click', (e) => {
  if (!searchInput.contains(e.target) && !acList.contains(e.target)) hideAc();
});

function setAcActive(idx, items) {
  items.forEach(i => i.classList.remove('active'));
  acIndex = Math.max(-1, Math.min(idx, items.length - 1));
  if (acIndex >= 0) items[acIndex].classList.add('active');
}

function hideAc() {
  acList.hidden = true;
  acList.innerHTML = '';
  acIndex = -1;
}

async function fetchAutocomplete(q) {
  try {
    const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`);
    const data = await res.json();
    if (!Array.isArray(data) || !data.length) { hideAc(); return; }
    renderAc(data.slice(0, 10));
  } catch { hideAc(); }
}

function renderAc(items) {
  acList.innerHTML = '';
  items.forEach(item => {
    const li = document.createElement('li');
    // BM autocomplete returns { value: "286002", label: "YM1KK [286002]" }
    const dmrId    = item.value || item.id || item.dmrid || '';
    const rawLabel = item.label || item.callsign || item.name || '';
    // Strip the " [286002]" suffix to get just the callsign
    const callSign = rawLabel ? rawLabel.replace(/\s*\[\d+\]\s*$/, '').trim() : (dmrId || '?');
    li.innerHTML = `<span>${escHtml(callSign)}</span><span class="ac-id">${escHtml(String(dmrId))}</span>`;
    li.addEventListener('click', () => {
      searchInput.value = callSign;
      hideAc();
      selectRepeater(dmrId, callSign);
    });
    acList.appendChild(li);
  });
  acList.hidden = false;
  acIndex = -1;
}

// ─── Select repeater ──────────────────────────────────────────────────────────
async function selectRepeater(dmrId, callsign) {
  if (watchedId) socket.emit('unwatch');
  resetCallState();
  stopPolling();

  watchedId = String(dmrId);
  socket.emit('watch', { dmrId: watchedId });

  idleMsg.textContent = `${callsign} — aktif çağrı bekleniyor…`;
  repCallsign.textContent = callsign;
  repeaterCard.style.display = '';
  lhCard.style.display = '';
  idleCard.style.display = '';
  activeCard.classList.add('hidden');

  // Load repeater info
  try {
    const res = await fetch(`/api/repeater/${encodeURIComponent(watchedId)}`);
    const r = await res.json();
    fillRepeaterCard(r);
  } catch (e) {
    showSnack('Röle bilgisi alınamadı: ' + e.message);
  }

  // Load last heard
  await refreshLastHeard();

  // Start polling fallback if MQTT not connected
  if (!mqttOnline) startPolling();
}

function fillRepeaterCard(r) {
  repCallsign.textContent = r.callsign || r.name || watchedId;
  // status: 0=offline, 1+=online; also check statusText
  const isOnline = r.status > 0 || r.online === true;
  repStatDot.className = 'status-dot ' + (isOnline ? 'online' : 'offline');

  riId.textContent    = fmt(r.id);
  riCity.textContent  = fmt(r.city);
  riCntry.textContent = fmt(r.country);
  riHw.textContent    = fmt(r.hardware || r.hw);
  riFw.textContent    = fmt(r.firmware || r.fw);
  riState.textContent = fmt(r.statusText || r.state || (isOnline ? 'Çevrimiçi' : 'Çevrimdışı'));

  // v2 API returns tx/rx as plain strings like "439.2250"
  const tx = parseFloat(r.tx || r.tx_freq || r.txFrequency || 0);
  const rx = parseFloat(r.rx || r.rx_freq || r.rxFrequency || 0);
  riTx.textContent  = fmtFreq(tx);
  riRx.textContent  = fmtFreq(rx);
  riShift.textContent = (tx && rx) ? ((tx - rx >= 0 ? '+' : '') + (tx - rx).toFixed(4) + ' MHz') : '—';
  riCc.textContent  = fmt(r.colorcode || r.color_code);
  // v2 uses 'agl' (above ground level in meters)
  riAntM.textContent = (r.agl || r.agl_height) ? (r.agl || r.agl_height) + ' m' : '—';
}

// ─── Call display helpers ─────────────────────────────────────────────────────

// Returns HTML: <b>TA2MVX</b> <span class="id-name">[Toygar]</span> <span class="id-num">(2861397)</span>
function fmtCallerHtml(callsign, name, dmrid) {
  const cs   = callsign || String(dmrid || '?');
  const idStr = String(dmrid || '');
  let html = `<b>${escHtml(cs)}</b>`;
  if (name) html += ` <span class="id-name">[${escHtml(name)}]</span>`;
  if (idStr && idStr !== cs && NUMERIC_ID.test(idStr)) {
    html += ` <span class="id-num">(${escHtml(idStr)})</span>`;
  }
  return html;
}

// Returns HTML: <b>Turkey</b> <span class="id-num">(91)</span>
function fmtTgHtml(name, id) {
  const idStr = String(id || '');
  if (name) return `<b>${escHtml(name)}</b> <span class="id-num">(${escHtml(idStr)})</span>`;
  return `<b>${escHtml(idStr || '?')}</b>`;
}

// Returns destination HTML depending on call type (0=Private, else Group)
function fmtDestHtml(callType, destId, destName) {
  const idStr = String(destId || '');
  if (callType === 0) {
    const c = idStr ? dmrCache.get(idStr) : null;
    return fmtCallerHtml((c && c.callsign) || idStr || '?', (c && c.name) || destName || '', idStr);
  }
  const tg = idStr ? tgCache.get(idStr) : null;
  return fmtTgHtml((tg && tg.name) || destName || '', idStr);
}

async function resolveTalkgroup(id) {
  if (tgCache.has(id)) return;
  try {
    const res  = await fetch(`/api/talkgroup/${encodeURIComponent(id)}`);
    const data = await res.json();
    tgCache.set(id, (data && data.name) ? { name: data.name } : null);
  } catch { tgCache.set(id, null); }
}

// ─── Last Heard ───────────────────────────────────────────────────────────────
const NUMERIC_ID = /^\d{5,10}$/;

async function refreshLastHeard() {
  if (!watchedId) return;
  try {
    const res  = await fetch(`/api/lastheard/${encodeURIComponent(watchedId)}`);
    const rows = await res.json();
    if (!Array.isArray(rows) || !rows.length) return;
    // Iterate oldest-first so insertBefore(firstChild) builds newest-at-top.
    // Don't wipe the table — dedup (lhSeenSet) prevents duplicate inserts.
    [...rows].reverse().forEach(row => appendLhRow(row, false));
    batchResolveAndUpdate(lhTbody);
  } catch { /* silent */ }
}

// Stable dedup key: uses BM's session Start time so live events and ring-buffer
// rows for the same call always produce the same key.
function lhRowKey(row) {
  const ts = row.Start || 0;  // BM Start — consistent across live event + ring buffer
  return `${row.SourceID || '?'}-${row.Slot || 0}-${ts}`;
}

function appendLhRow(row, flash = true) {
  const key = lhRowKey(row);
  if (lhSeenSet.has(key)) return; // duplicate — already added live
  lhSeenSet.add(key);

  const tr = document.createElement('tr');
  if (flash) tr.classList.add('row-new');

  const srcId    = String(row.SourceID || '');
  const srcCall  = row.SourceCall || '';
  const srcName  = row.SourceName || '';
  const destId   = String(row.DestinationID  || '');
  const destName = row.DestinationName || '';
  const callType = row.CallType != null ? Number(row.CallType) : 1; // 0=Private, 1=Group
  const slot     = row.Slot     || '';
  const dur      = row.Duration || 0;
  const ts       = row.DateTime || row.Start || row.ts;

  const cachedSrc = srcId ? dmrCache.get(srcId) : null;
  const shownCall = srcCall  || (cachedSrc && cachedSrc.callsign) || (NUMERIC_ID.test(srcId) ? srcId : '?');
  const shownName = srcName  || (cachedSrc && cachedSrc.name)     || '';

  const ctClass = callType === 0 ? 'ct-badge ct-private' : 'ct-badge ct-group';
  const ctLabel = callType === 0 ? 'Private' : 'Group';

  tr.dataset.dmrid    = srcId;
  tr.dataset.destid   = destId;
  tr.dataset.calltype = String(callType);

  tr.innerHTML = `
    <td>${relTime(ts)}</td>
    <td class="lh-callsign" data-field="src">${fmtCallerHtml(shownCall, shownName, srcId)}</td>
    <td class="lh-dest"     data-field="dest">${fmtDestHtml(callType, destId, destName)}</td>
    <td><span class="${ctClass}">${ctLabel}</span></td>
    <td class="lh-slot">${slot ? 'TS' + slot : '—'}</td>
    <td class="lh-duration">${dur ? dur + 's' : '—'}</td>`;

  lhTbody.insertBefore(tr, lhTbody.firstChild);
  while (lhTbody.children.length > 50) lhTbody.removeChild(lhTbody.lastChild);

  // Kick off async resolution for anything still numeric
  const needSrc  = srcId  && NUMERIC_ID.test(srcId)  && !srcCall  && !cachedSrc;
  const needDest = destId && NUMERIC_ID.test(destId) && !destName;
  if (needSrc)  resolveSingleId(srcId).then(() => updateRowFromCache(tr));
  if (needDest) {
    if (callType === 0) resolveSingleId(destId).then(() => updateRowFromCache(tr));
    else if (!tgCache.has(destId)) resolveTalkgroup(destId).then(() => updateRowFromCache(tr));
  }
}

async function resolveSingleId(id) {
  if (dmrCache.has(id)) return;
  try {
    const res  = await fetch(`/api/user/${encodeURIComponent(id)}`);
    const data = await res.json();
    dmrCache.set(id, (data && data.callsign) ? { callsign: data.callsign, name: data.name || '' } : null);
  } catch { dmrCache.set(id, null); }
}

async function batchResolveAndUpdate(tbody) {
  const userIds = new Set();
  const tgIds   = new Set();

  for (const tr of tbody.querySelectorAll('tr[data-dmrid]')) {
    const srcId    = tr.dataset.dmrid;
    const destId   = tr.dataset.destid;
    const callType = Number(tr.dataset.calltype);

    if (srcId  && NUMERIC_ID.test(srcId)  && !dmrCache.has(srcId))  userIds.add(srcId);
    if (destId && NUMERIC_ID.test(destId)) {
      if (callType === 0 && !dmrCache.has(destId)) userIds.add(destId);
      else if (callType !== 0 && !tgCache.has(destId)) tgIds.add(destId);
    }
  }

  const tasks = [];
  if (userIds.size) {
    tasks.push(
      fetch(`/api/users?ids=${[...userIds].join(',')}`)
        .then(r => r.json())
        .then(data => { for (const [id, info] of Object.entries(data)) dmrCache.set(String(id), info); })
        .catch(() => {})
    );
  }
  if (tgIds.size) {
    tasks.push(Promise.allSettled([...tgIds].map(resolveTalkgroup)));
  }

  await Promise.allSettled(tasks);
  for (const tr of tbody.querySelectorAll('tr[data-dmrid]')) updateRowFromCache(tr);
}

function updateRowFromCache(tr) {
  const srcId    = tr.dataset.dmrid;
  const destId   = tr.dataset.destid;
  const callType = Number(tr.dataset.calltype);
  const srcEl    = tr.querySelector('[data-field="src"]');
  const destEl   = tr.querySelector('[data-field="dest"]');

  if (srcId && srcEl) {
    const info = dmrCache.get(srcId);
    if (info && info.callsign) srcEl.innerHTML = fmtCallerHtml(info.callsign, info.name, srcId);
  }
  if (destId && destEl) {
    if (callType === 0) {
      const info = dmrCache.get(destId);
      if (info && info.callsign) destEl.innerHTML = fmtCallerHtml(info.callsign, info.name, destId);
    } else {
      const info = tgCache.get(destId);
      if (info && info.name) destEl.innerHTML = fmtTgHtml(info.name, destId);
    }
  }
}

lhClearBtn.addEventListener('click', () => { lhTbody.innerHTML = ''; });

// ─── MQTT call events ─────────────────────────────────────────────────────────
socket.on('call_event', async (payload) => {
  const ev = payload.Event;

  if (ev === 'Session-Start') {
    await showActiveCall(payload);
  } else if (ev === 'Session-Update') {
    updateCallStats(payload);
  } else if (ev === 'Session-Stop') {
    endActiveCall(payload);
  } else if (ev === 'Signal-Strength') {
    statRssi.textContent = payload.Strength != null ? payload.Strength + ' dBm' : '—';
  } else if (ev === 'Loss-Rate') {
    const pct = payload.TotalCount > 0
      ? ((payload.LossCount / payload.TotalCount) * 100).toFixed(1) + '%'
      : '0%';
    statLoss.textContent = pct;
  }
});

// Shows the active call overlay; fetches registry data to resolve callsign/name
async function showActiveCall(payload) {
  callActive    = true;
  activeCallInfo = null;
  startTimer();

  const srcId    = payload.SourceID      || '?';
  const srcCall  = payload.SourceCall    || '';
  const srcName  = payload.SourceName    || '';
  const destId   = String(payload.DestinationID   || '');
  const destName = payload.DestinationName || '';
  const callType = resolveCallType(payload);
  const slot     = payload.Slot || '';

  activeModeBadge.textContent = 'DMR' + (slot ? ' TS' + slot : '');

  // Call-type badge
  activeCallTypeEl.textContent = callType === 0 ? 'Private' : 'Group';
  activeCallTypeEl.className   = callType === 0 ? 'call-type-badge ct-private' : 'call-type-badge ct-group';

  statRssi.textContent     = '—';
  statLoss.textContent     = '—';
  statBer.textContent      = '—';
  statDuration.textContent = '—';

  const cached    = dmrCache.get(String(srcId));
  const shownCall = srcCall || (cached && cached.callsign) || String(srcId);
  const shownName = srcName || (cached && cached.name)     || '';

  activeCallsign.innerHTML  = fmtCallerHtml(shownCall, shownName, srcId);
  activeLocation.textContent = '';
  activeFlag.textContent     = '🏳';

  // Destination shown both in the compact header and as a detail row in the body
  const destHtmlNow = fmtDestHtml(callType, destId, destName);
  activeTarget.innerHTML = destHtmlNow;
  activeName.innerHTML   = destHtmlNow;

  activeCard.classList.remove('hidden');
  idleCard.style.display = 'none';

  // Async: enrich caller from registry if stream didn't include callsign
  if (!srcCall && !cached) {
    try {
      const res  = await fetch(`/api/user/${encodeURIComponent(srcId)}`);
      const user = await res.json();
      if (user && user.callsign) {
        dmrCache.set(String(srcId), { callsign: user.callsign, name: user.name || '' });
        activeCallsign.innerHTML = fmtCallerHtml(user.callsign, user.name || '', srcId);
      }
    } catch { /* keep stream data */ }
  }

  // Async: enrich destination
  if (callType === 0 && destId && NUMERIC_ID.test(destId)) {
    // Private call — resolve destination person from registry
    resolveSingleId(destId).then(() => {
      const info = dmrCache.get(destId);
      if (!info || !info.callsign) return;
      const h = fmtCallerHtml(info.callsign, info.name, destId);
      activeTarget.innerHTML = h;
      activeName.innerHTML   = h;
    });
  } else if (callType !== 0 && destId && !destName && !tgCache.has(destId)) {
    // Group call — resolve talkgroup name
    resolveTalkgroup(destId).then(() => {
      const info = tgCache.get(destId);
      if (!info || !info.name) return;
      const h = fmtTgHtml(info.name, destId);
      activeTarget.innerHTML = h;
      activeName.innerHTML   = h;
    });
  }

  // Snapshot for endActiveCall
  activeCallInfo = {
    srcId,
    srcCall  : shownCall,
    srcName  : shownName,
    destId, destName, callType, slot,
    tgName   : destName,
    start    : payload.Start || 0,
  };
}

function updateCallStats(payload) {
  if (!callActive) return;
  if (payload.Loss    != null) statLoss.textContent = payload.Loss.toFixed(1)    + '%';
  if (payload.BER     != null) statBer.textContent  = payload.BER.toFixed(2)     + '%';
  if (payload.Strength != null) statRssi.textContent = payload.Strength + ' dBm';
}

function endActiveCall(stopPayload) {
  stopTimer();
  callActive = false;

  const srcId    = stopPayload.SourceID      || (activeCallInfo && activeCallInfo.srcId)    || '';
  const srcCall  = stopPayload.SourceCall    || (activeCallInfo && activeCallInfo.srcCall)   || '';
  const srcName  = stopPayload.SourceName    || (activeCallInfo && activeCallInfo.srcName)   || '';
  const destId   = stopPayload.DestinationID   || (activeCallInfo && activeCallInfo.destId) || '';
  const destName = stopPayload.DestinationName || (activeCallInfo && activeCallInfo.tgName) || '';
  const callType = stopPayload.GroupCall != null || stopPayload.CallType != null
                   ? resolveCallType(stopPayload)
                   : (activeCallInfo ? activeCallInfo.callType : 1);
  const slot     = stopPayload.Slot || (activeCallInfo && activeCallInfo.slot) || '';
  const dur      = stopPayload.Duration || timerSeconds;
  const start    = stopPayload.Start  || (activeCallInfo && activeCallInfo.start) || 0;

  activeCallInfo = null;

  appendLhRow({
    DateTime        : Math.floor(Date.now() / 1000),
    Start           : start,
    SourceID        : srcId,
    SourceCall      : srcCall,
    SourceName      : srcName,
    DestinationID   : destId,
    DestinationName : destName,
    CallType        : callType,
    Slot            : slot,
    Duration        : dur,
  });

  activeCallTypeEl.className = 'call-type-badge hidden';
  activeCard.classList.add('hidden');
  idleCard.style.display = '';
}

function resetCallState() {
  stopTimer();
  callActive     = false;
  activeCallInfo = null;
  lhSeenSet.clear();
  activeCallTypeEl.className = 'call-type-badge hidden';
  activeCard.classList.add('hidden');
  idleCard.style.display = '';
  lhTbody.innerHTML = '';
}

// ─── Duration timer ───────────────────────────────────────────────────────────
function startTimer() {
  stopTimer();
  timerSeconds = 0;
  activeTimerEl.textContent = '0:00';
  timerInterval = setInterval(() => {
    timerSeconds++;
    activeTimerEl.textContent = fmtSeconds(timerSeconds);
    statDuration.textContent  = fmtSeconds(timerSeconds);
  }, 1000);
}

function stopTimer() {
  if (timerInterval) { clearInterval(timerInterval); timerInterval = null; }
}

// ─── Polling fallback (when MQTT unavailable) ─────────────────────────────────
function startPolling() {
  stopPolling();
  setMqttBadge('polling');
  pollingTimer = setInterval(refreshLastHeard, 10000);
}

function stopPolling() {
  if (pollingTimer) { clearInterval(pollingTimer); pollingTimer = null; }
}

// ─── Security: HTML escaping ──────────────────────────────────────────────────
function escHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
