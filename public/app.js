// App shell: toolbar, object browser, properties, menus, network sync, files.
import { S, on, emit, api, changed, checkpoint, undo, redo, newDesign, loadDesign, computeDiff, sendChanges, deviceInfo, netDevice, placedDeviceNames, effectiveRoutes, splitKey, rkey, applyRoutes, toast, READ_ONLY_MSG, renameDeviceInDesign, renameTxChannelInDesign, pageDeviceNames, switchPage, addPage, deletePage, movePage, liveRoute, uid, clockOf, clockSummary, leaderName } from './state.js';
import { initCanvas, render, addDevice, addAnnotation, deleteSelection, disconnectPins, disconnectDevice, zoomToFit, zoomBy, autoArrange, selectAll, viewCenter, focusDevice, copySelection, pasteClipboard, duplicateSelection, alignSelection, pageSVG } from './canvas.js';
import { initMatrix, renderMatrix } from './matrix.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let propsDevice = null;
// ---------- boot ----------
try { const saved = JSON.parse(localStorage.getItem('patchbay.design')); if (saved) loadDesign(saved); } catch (_) {}
S.mode = localStorage.getItem('patchbay.mode') || 'live';
initCanvas($('#canvas'));
initMatrix($('#matrix'));
connect();
setMode(S.mode, true);
setView('canvas');

on('render', () => { renderDevList(); renderProps(); renderChrome(); });
on('selection', renderProps);
on('view', renderChrome);
on('toast', ({ msg, level }) => {
  const t = document.createElement('div'); t.className = `toast ${level}`; t.textContent = msg;
  $('#toasts').append(t); setTimeout(() => t.remove(), 4000);
});
on('status-hint', (s) => { $('#status-hint').textContent = s; });
on('hide-menu', hideMenu);
on('context-menu', showContextMenu);
on('edit-label', editLabel);
render(); renderDevList(); renderProps(); renderChrome();

// ---------- network ----------
function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('state', (e) => {
    S.net = JSON.parse(e.data);
    for (const d of S.net.devices) {
      S.design.cache[d.name] = { model: d.model, ip: d.ip, tx: d.tx.map(({ num, name }) => ({ num, name })), rx: d.rx.map(({ num, name }) => ({ num, name })) };
    }
    if (S.mode === 'live') syncDesignFromNetwork();
    if (!S.connected) { S.connected = true; }
    changed();
  });
  es.addEventListener('logs', (e) => { S.logs = JSON.parse(e.data); renderLog(); });
  es.addEventListener('log', (e) => {
    const l = JSON.parse(e.data); S.logs.push(l); if (S.logs.length > 300) S.logs.shift(); renderLog();
    if (l.level === 'error') toast(l.msg, 'error');
  });
  es.onerror = () => { S.connected = false; renderChrome(); };
  es.onopen = () => { S.connected = true; renderChrome(); };
}

/** In live mode the design's routing mirrors the network for every device we can see. */
function syncDesignFromNetwork() {
  for (const d of S.net.devices) {
    if (!d.online) continue;
    for (const c of d.rx) {
      const k = rkey(d.name, c.num);
      if (c.txDevice) S.design.routes[k] = { txDevice: c.txDevice, txChannel: c.txChannel };
      else delete S.design.routes[k];
    }
  }
}

// ---------- toolbar ----------
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-cmd]'); if (!b) return;
  command(b.dataset.cmd);
});
$('#mode-seg').addEventListener('click', (e) => { const b = e.target.closest('[data-mode]'); if (b) setMode(b.dataset.mode); });
$('#view-seg').addEventListener('click', (e) => { const b = e.target.closest('[data-view]'); if (b) setView(b.dataset.view); });
$('#log-toggle').addEventListener('click', () => { const l = $('#log'); l.hidden = !l.hidden; $('#log-toggle').textContent = l.hidden ? 'Event log ▴' : 'Event log ▾'; renderLog(); });
$('#dev-search').addEventListener('input', renderDevList);
$('#file-input').addEventListener('change', openFile);

async function command(c) {
  switch (c) {
    case 'new':
      if (S.design.objects.length && !confirm('Start a new, empty design? Unsaved changes to this design are lost (the network is not changed).')) return;
      { const cache = S.design.cache; loadDesign({ ...newDesign(), cache }); }
      if (S.mode === 'live') syncDesignFromNetwork();
      changed(); break;
    case 'open': openDesign(); break;
    case 'settings': showSettings(); break;
    case 'save': saveFile(); break;
    case 'undo': undo(); break;
    case 'redo': redo(); break;
    case 'send': showSendDialog(); break;
    case 'retrieve':
      if (!confirm('Replace the routing in this design with the routing currently on the network?')) return;
      checkpoint(); syncDesignFromNetwork(); changed(); toast('Routing retrieved from network'); break;
    case 'zoom-in': zoomBy(1.25); break;
    case 'zoom-out': zoomBy(0.8); break;
    case 'fit': zoomToFit(); break;
    case 'arrange': autoArrange(); break;
    case 'refresh': api('/api/refresh', {}).then(() => toast('Scanning network…')); break;
    case 'place-all': placeAll(); break;
    case 'more': showMoreMenu(); break;
    case 'copy': doCopy(); break;
    case 'paste': doPaste(); break;
    case 'duplicate': doPaste(duplicateSelection()); break;
    case 'export-svg': exportSVG(); break;
    case 'print': printPage(); break;
    case 'add-page': addPage(); break;
    case 'save-snapshot': saveSnapshotDialog(); break;
  }
}

function placeAll() {
  const placed = pageDeviceNames();
  const todo = S.net.devices.filter((d) => !placed.has(d.name));
  if (!todo.length) { toast('Every discovered device is already on this page'); return; }
  checkpoint();
  const c = viewCenter();
  todo.forEach((d, i) => { const o = addDevice(d.name, c.x + i * 30, c.y + i * 30); });
  S.history.splice(S.history.length - todo.length, todo.length); // collapse into one undo step
  autoArrange();
  if (S.view !== 'canvas') setView('canvas');
}

function setMode(m, silent) {
  if (m === 'live' && S.mode === 'offline' && !silent) {
    const diff = computeDiff();
    if (diff.length && !confirm(`Your offline design has ${diff.length} routing change(s) that are not on the network.\n\nGoing live discards them and shows the network as it is. Use "Send to network" first to keep them.\n\nGo live anyway?`)) return;
  }
  S.mode = m; localStorage.setItem('patchbay.mode', m);
  if (m === 'live') syncDesignFromNetwork();
  document.body.classList.toggle('offline', m === 'offline');
  changed();
}

function setView(v) {
  S.view = v;
  $('#canvas').style.display = v === 'canvas' ? '' : 'none';
  $('#matrix').hidden = v !== 'matrix';
  document.body.classList.toggle('view-matrix', v === 'matrix');
  if (v === 'matrix') renderMatrix(); else render();
  renderChrome();
}

function renderChrome() {
  renderPageTabs();
  renderSnapshots();
  renderClockChip();
  document.querySelectorAll('#mode-seg button').forEach((b) => b.classList.toggle('active', b.dataset.mode === S.mode));
  document.querySelectorAll('#view-seg button').forEach((b) => b.classList.toggle('active', b.dataset.view === S.view));
  $('#zoom-label').textContent = `${Math.round(S.design.view.k * 100)}%`;
  const n = S.mode === 'offline' ? computeDiff().length : 0;
  $('#diff-badge').textContent = n; $('#diff-badge').classList.toggle('zero', !n);
  const online = S.net.devices.filter((d) => d.online).length;
  $('#conn').textContent = S.connected ? `${online} device${online === 1 ? '' : 's'} online · ${S.net.drivers.join(' + ') || '—'}` : 'server disconnected';
  $('#conn').className = `conn ${S.connected ? 'ok' : 'bad'}`;
  $('#status-mode').textContent = S.mode === 'live' ? 'LIVE — changes apply immediately' : `OFFLINE — ${n} change${n === 1 ? '' : 's'} pending`;
  $('#status-mode').className = S.mode === 'live' ? 'live' : 'off';
  $('#ro-badge').hidden = !S.net.readOnly;
  $('#empty-hint').hidden = !(S.view === 'canvas' && !S.design.objects.length);
  const sel = S.sel.objects.size ? `${S.sel.objects.size} object(s) selected` : S.sel.pins.length ? `${S.sel.pins.length} node(s) selected — drag one to wire them all` : S.sel.wire ? '1 wire selected' : '';
  $('#status-sel').textContent = sel;
  document.title = `${S.design.name} — Patchbay`;
}

// ---------- clock badges ----------
function clockBadge(d) {
  const c = clockOf(d);
  if (!c) return '';
  if (c.role === 'leader') return `<span class="clk lead" title="${esc(clockTitle(c))}">${c.preferred ? '★ ' : ''}Leader</span>`;
  return `<span class="clk follow" title="${esc(clockTitle(c))}">Follower</span>`;
}
function clockTitle(c) {
  const lines = [c.role === 'leader' ? `Clock leader${c.preferred ? ' (preferred leader)' : ''}` : 'Clock follower'];
  lines.push(c.ptpVersion === 1 ? 'Dante clock (PTPv1)' : `AES67 clock (PTPv2, domain ${c.domain})`);
  return lines.join('\n');
}
function renderClockChip() {
  const el = $('#clock-chip'); if (!el) return;
  const s = clockSummary();
  let text, cls = '', title;
  if (!s.listening) { text = 'Clock: not monitored'; cls = 'muted'; title = 'Patchbay could not listen for clock (PTP) messages. See the event log.'; }
  else if (s.split) { text = `⚠ ${s.split.length} clock leaders`; cls = 'bad'; title = `More than one device is acting as Dante clock leader: ${s.split.map(leaderName).join(', ')}.\nThis usually means the network is split (different VLANs/switches) or a device is isolated, and audio between them will not stay in sync.`; }
  else if (s.primary) { text = `Clock leader: ${leaderName(s.primary)}${s.primary.info.preferred ? ' ★' : ''}`; cls = 'ok'; title = `${clockTitle(s.primary.info)}\nClock ID ${s.primary.info.clockId}  ·  ${s.primary.ip}\nClick to show this device.`; }
  else if (s.onlineDante) { text = 'Clock: no leader heard'; cls = 'warn'; title = 'No Dante clock leader has been heard on the network yet. If this persists, check that this PC is on the same network/VLAN as the devices.'; }
  else { text = 'Clock: —'; cls = 'muted'; title = 'No devices online.'; }
  el.textContent = text; el.className = `conn clock ${cls}`; el.title = title;
  el.dataset.dev = s.primary && !s.split ? s.primary.device || '' : '';
}
$('#clock-chip').addEventListener('click', () => {
  const s = clockSummary();
  if (s.split || !s.primary) { showClockDialog(); return; }
  if (s.primary.device && S.view === 'canvas' && pageOfDeviceSafe(s.primary.device) >= 0) focusDevice(s.primary.device);
  else showClockDialog();
});
const pageOfDeviceSafe = (n) => S.design.pages.findIndex((p) => p.objects.some((o) => o.type === 'device' && o.device === n));
function showClockDialog() {
  const s = clockSummary();
  const rows = S.net.devices.filter((d) => d.online).map((d) => ({ d, c: clockOf(d) }))
    .sort((a, b) => (a.c?.role === 'leader' ? 0 : a.c ? 1 : 2) - (b.c?.role === 'leader' ? 0 : b.c ? 1 : 2) || a.d.name.localeCompare(b.d.name));
  const extra = s.leaders.filter((l) => !l.device);
  modal(`<h3>Clock status</h3>
    ${!s.listening ? '<p class="warn">Patchbay could not listen for clock (PTP) messages, so roles below may be missing. See the event log.</p>' : ''}
    ${s.split ? `<p class="warn">More than one Dante clock leader: ${s.split.map((l) => esc(leaderName(l))).join(', ')}. Devices following different leaders will drift apart. Check cabling, VLANs and switch settings.</p>` : ''}
    <div class="difftab"><table><tr><th>Device</th><th>Role</th><th>Preferred</th><th>Clock ID</th><th>PTP</th></tr>
    ${rows.map(({ d, c }) => `<tr><td>${esc(d.name)}</td><td>${c ? (c.role === 'leader' ? '<b>Leader</b>' : 'Follower') : '<span class="muted">not heard</span>'}</td><td>${c?.role === 'leader' ? (c.preferred ? '★ yes' : 'no') : ''}</td><td class="muted">${esc(c?.clockId || '')}</td><td class="muted">${c ? (c.ptpVersion === 1 ? 'v1 (Dante)' : `v2 (AES67) d${esc(c.domain)}`) : ''}</td></tr>`).join('')}
    ${extra.map((l) => `<tr><td>${esc(l.ip)} <span class="muted">(not a discovered device)</span></td><td><b>Leader</b></td><td>${l.info.preferred ? '★ yes' : 'no'}</td><td class="muted">${esc(l.info.clockId)}</td><td class="muted">v${l.info.ptpVersion}</td></tr>`).join('')}
    </table></div>
    <p class="muted">Patchbay listens to the clock (PTP) traffic only; it does not change clock settings. "Preferred" means the leader has Preferred Leader set. Followers are shown once they have sent a delay request, which can take up to a minute after start-up.</p>`, null);
}

// ---------- object browser ----------
function renderDevList() {
  const q = $('#dev-search').value.toLowerCase();
  const placed = placedDeviceNames();
  const names = new Set([...S.net.devices.map((d) => d.name), ...placed]);
  const list = [...names].sort().map(deviceInfo).filter((d) => !q || d.name.toLowerCase().includes(q) || (d.model || '').toLowerCase().includes(q));
  $('#dev-count').textContent = `(${S.net.devices.filter((d) => d.online).length})`;
  $('#dev-list').innerHTML = list.map((d) => `
    <li draggable="true" data-dev="${esc(d.name)}" class="${placed.has(d.name) ? 'placed' : ''}" title="Drag onto the canvas, or double-click">
      <span class="dot ${!d.present ? 'missing' : d.online ? (d.error ? 'err' : 'on') : 'off'}"></span>
      <span class="dn">${esc(d.name)}<small>${clockBadge(d)}${esc(d.model || d.ip || '')}</small></span>
      <span class="io">${d.rx.length}×${d.tx.length}</span>
    </li>`).join('') || '<li class="none">No devices found yet.<br><small>Check that this PC is on the Dante network, or start with <code>--sim</code>.</small></li>';
}
$('#dev-list').addEventListener('dragstart', (e) => { const li = e.target.closest('[data-dev]'); if (li) e.dataTransfer.setData('text/x-device', li.dataset.dev); });
$('#dev-list').addEventListener('dblclick', (e) => { const li = e.target.closest('[data-dev]'); if (li) { if (S.view !== 'canvas') setView('canvas'); addDevice(li.dataset.dev); } });
$('#dev-list').addEventListener('click', (e) => {
  const li = e.target.closest('[data-dev]'); if (!li) return;
  const o = S.design.objects.find((x) => x.type === 'device' && x.device === li.dataset.dev);
  S.sel.objects = new Set(o ? [o.id] : []); S.sel.wire = null; S.sel.pins = [];
  propsDevice = li.dataset.dev; render(); renderProps();
});
document.querySelectorAll('[data-annot]').forEach((li) => {
  li.addEventListener('dragstart', (e) => e.dataTransfer.setData('text/x-annotation', li.dataset.annot));
  li.addEventListener('dblclick', () => addAnnotation(li.dataset.annot));
});

// ---------- properties ----------

function renderProps() {
  const el = $('#props');
  const sel = [...S.sel.objects].map((id) => S.design.objects.find((o) => o.id === id)).filter(Boolean);
  if (S.sel.wire) return void (el.innerHTML = wireProps(S.sel.wire));
  if (sel.length > 1) return void (el.innerHTML = `<p class="muted">${sel.length} objects selected.</p><button class="wide" data-pcmd="del">Remove from design</button>`);
  const o = sel[0];
  if (o?.type === 'text') return void (el.innerHTML = `<label>Text<input data-prop="text" value="${esc(o.text)}"></label><label>Size<input type="number" data-prop="size" value="${o.size || 16}" min="8" max="96"></label><label>Color<input type="color" data-prop="color" value="${o.color || '#22303f'}"></label>`);
  if (o?.type === 'group') return void (el.innerHTML = `<label>Label<input data-prop="label" value="${esc(o.label)}"></label><label>Color<input type="color" data-prop="color" value="${o.color || '#6b8fb8'}"></label><p class="muted">Moving a group moves everything inside it.</p>`);
  const name = o?.type === 'device' ? o.device : (!sel.length ? propsDevice : null);
  if (!name) { el.innerHTML = designProps(); return; }
  el.innerHTML = deviceProps(name, o);
}

function designProps() {
  const devs = S.design.objects.filter((o) => o.type === 'device').length;
  return `<label>Design name<input data-dprop="name" value="${esc(S.design.name)}"></label>
    <dl class="kv"><dt>Devices on canvas</dt><dd>${devs}</dd><dt>Routes in design</dt><dd>${Object.keys(S.design.routes).length}</dd>
    <dt>Network</dt><dd>${S.net.devices.length} device(s)</dd></dl>
    <p class="muted">Select an object, wire or node to see its properties.</p>`;
}

function deviceProps(name, o) {
  const d = deviceInfo(name);
  const canWrite = d.present && d.online && !S.net.readOnly;
  const pen = (side, c) => (canWrite ? `<button class="pen" data-pcmd="ren-ch" data-dev="${esc(name)}" data-side="${side}" data-num="${c.num}" title="Rename channel on the network">✎</button>` : '');
  const routes = effectiveRoutes();
  const rows = d.rx.map((c) => {
    const r = routes.get(rkey(name, c.num));
    return `<tr><td class="num">${c.num}</td><td>${esc(c.name)}${pen('rx', c)}</td><td>${r ? `<span class="pill st-${r.state}" title="${esc(r.label)}">${esc(r.txChannel)}@${esc(r.txDevice)}</span>` : '<span class="muted">—</span>'}</td></tr>`;
  }).join('');
  const subs = d.tx.map((c) => {
    let n = 0; for (const r of routes.values()) if (r.txDevice === name && r.txChannel === c.name) n++;
    return `<tr><td class="num">${c.num}</td><td>${esc(c.name)}${pen('tx', c)}</td><td>${n ? `${n} receiver${n > 1 ? 's' : ''}` : '<span class="muted">—</span>'}</td></tr>`;
  }).join('');
  const isSim = d.driver === 'sim';
  const g = d.diag;
  const ago = (ms) => { if (!ms) return 'never'; const s = Math.round((Date.now() - ms) / 1000); return s < 60 ? `${s}s ago` : `${Math.round(s / 60)} min ago`; };
  const health = g ? `<h4>Control protocol</h4><dl class="kv">
      <dt>Requests</dt><dd>${g.requests} sent, ${g.replies} answered</dd>
      <dt>Timeouts</dt><dd class="${g.timeouts ? 'bad' : ''}">${g.timeouts}</dd>
      <dt>Errors</dt><dd class="${g.errors ? 'bad' : ''}">${g.errors}</dd>
      <dt>Avg reply</dt><dd>${g.avgRttMs != null ? `${g.avgRttMs.toFixed(1)} ms` : '—'}</dd>
      <dt>Last reply</dt><dd>${ago(g.lastReplyMs)}${g.lastResult != null ? ` (result 0x${g.lastResult.toString(16).padStart(4, '0')})` : ''}</dd>
      ${g.lastError ? `<dt>Last problem</dt><dd class="bad">${esc(g.lastError)}</dd>` : ''}</dl>` : '';
  const ck = clockOf(d);
  const clockHtml = d.present && d.online ? `<h4>Clock</h4><dl class="kv">
      <dt>Role</dt><dd>${ck ? (ck.role === 'leader' ? `<b>Leader</b>${ck.preferred ? ' ★ preferred' : ''}` : 'Follower') : '<span class="muted">Not heard yet</span>'}</dd>
      ${ck ? `<dt>Protocol</dt><dd>${ck.ptpVersion === 1 ? 'Dante (PTPv1)' : `AES67 (PTPv2, domain ${esc(ck.domain)})`}</dd>
      <dt>Clock ID</dt><dd>${esc(ck.clockId)}</dd>
      ${ck.role === 'leader' && ck.stratum != null ? `<dt>Stratum</dt><dd>${ck.stratum}</dd>` : ''}
      ${ck.syncIntervalMs ? `<dt>Sync interval</dt><dd>${ck.syncIntervalMs} ms</dd>` : ''}
      ${(d.clock || []).length > 1 ? `<dt>Also</dt><dd>${d.clock.filter((x) => x !== ck).map((x) => `${x.role} on PTPv${x.ptpVersion}`).join(', ')}</dd>` : ''}` : ''}
    </dl>` : '';
  return `
    <div class="dev-head"><span class="dot ${!d.present ? 'missing' : d.online ? 'on' : 'off'}"></span><b>${esc(name)}</b>${clockBadge(d)}</div>
    ${o ? `<label>Canvas label<input data-prop="label" value="${esc(o.label || '')}" placeholder="${esc(name)}"></label>` : ''}
    <dl class="kv">
      <dt>Status</dt><dd>${!d.present ? 'Not on network' : d.online ? (d.error ? `Error: ${esc(d.error)}` : 'Online') : 'Offline'}</dd>
      <dt>Model</dt><dd>${esc(d.model || '—')}</dd>
      ${d.manufacturer ? `<dt>Maker</dt><dd>${esc(d.manufacturer)}</dd>` : ''}
      <dt>IP address</dt><dd>${esc(d.ip || '—')}</dd>
      <dt>Sample rate</dt><dd>${d.sampleRate ? `${d.sampleRate / 1000} kHz` : '—'}</dd>
      <dt>Encoding</dt><dd>${d.encoding ? `${d.encoding}-bit PCM` : '—'}</dd>
      <dt>Latency</dt><dd>${d.latencyMs != null ? `${+d.latencyMs.toFixed(3)} ms` : '—'}</dd>
      <dt>Channels</dt><dd>${d.rx.length} rx × ${d.tx.length} tx</dd>
      <dt>Source</dt><dd>${d.driver === 'sim' ? 'Simulator' : d.driver === 'dante' ? 'Dante network' : 'Design file (cached)'}</dd>
    </dl>
    ${clockHtml}
    ${o ? '' : `<button class="wide" data-pcmd="place" data-dev="${esc(name)}">Place on canvas</button>`}
    ${canWrite ? `<button class="wide" data-pcmd="ren-dev" data-dev="${esc(name)}">Rename device on network…</button>` : ''}
    ${isSim ? `<button class="wide" data-pcmd="sim-online" data-dev="${esc(name)}" data-on="${d.online ? 0 : 1}">${d.online ? 'Simulate going offline' : 'Bring back online'}</button>` : ''}
    ${d.rx.length ? `<h4>Receive channels</h4><table class="chtab"><tr><th>#</th><th>Name</th><th>Source</th></tr>${rows}</table>` : ''}
    ${d.tx.length ? `<h4>Transmit channels</h4><table class="chtab"><tr><th>#</th><th>Name</th><th>Feeds</th></tr>${subs}</table>` : ''}
    ${health}`;
}

function wireProps(k) {
  const [dev, num] = splitKey(k);
  const r = effectiveRoutes().get(k);
  if (!r) return '<p class="muted">Wire no longer exists.</p>';
  const rxName = deviceInfo(dev).rx.find((c) => c.num === num)?.name;
  return `<h4>Subscription</h4><dl class="kv">
    <dt>From (TX)</dt><dd>${esc(r.txDevice)} · ${esc(r.txChannel)}</dd>
    <dt>To (RX)</dt><dd>${esc(dev)} · ${num} ${esc(rxName || '')}</dd>
    <dt>Status</dt><dd><span class="pill st-${r.state}">${esc(r.label || r.state)}</span></dd></dl>
    <button class="wide danger" data-pcmd="del">Delete wire</button>`;
}

$('#props').addEventListener('input', (e) => {
  const t = e.target;
  if (t.dataset.dprop) { S.design.name = t.value; changed(); return; }
  if (!t.dataset.prop) return;
  const o = S.design.objects.find((x) => S.sel.objects.has(x.id)); if (!o) return;
  o[t.dataset.prop] = t.type === 'number' ? Number(t.value) : t.value;
  render(); renderChrome(); localStorage.setItem('patchbay.design', JSON.stringify(S.design));
});
$('#props').addEventListener('click', (e) => {
  const b = e.target.closest('[data-pcmd]'); if (!b) return;
  if (b.dataset.pcmd === 'del') deleteSelection();
  if (b.dataset.pcmd === 'place') { setView('canvas'); addDevice(b.dataset.dev); }
  if (b.dataset.pcmd === 'sim-online') api('/api/sim/online', { name: b.dataset.dev, online: b.dataset.on === '1' });
  if (b.dataset.pcmd === 'ren-dev') renameDeviceDialog(b.dataset.dev);
  if (b.dataset.pcmd === 'ren-ch') renameChannelDialog(b.dataset.dev, b.dataset.side, Number(b.dataset.num));
});

// ---------- context menu ----------
function showContextMenu({ x, y, hit, world }) {
  const items = [];
  if (hit.kind === 'pin') {
    const pins = S.sel.pins.some((p) => p.obj === hit.id && p.side === hit.side && p.num === hit.num) ? S.sel.pins : [{ obj: hit.id, side: hit.side, num: hit.num }];
    items.push([pins.length > 1 ? `Disconnect ${pins.length} nodes` : (hit.side === 'rx' ? 'Disconnect input' : 'Disconnect all wires from output'), () => disconnectPins(pins)]);
  } else if (hit.kind === 'wire') {
    S.sel.wire = hit.key; render();
    items.push(['Delete wire', () => deleteSelection()]);
  } else if (hit.kind === 'obj') {
    const o = S.design.objects.find((q) => q.id === hit.id);
    if (!S.sel.objects.has(o.id)) { S.sel.objects = new Set([o.id]); render(); renderProps(); }
    if (o.type === 'device') {
      items.push(['Rename label…', () => editLabel(o)]);
      items.push(['Disconnect all inputs', () => disconnectDevice(o.device, 'rx')]);
      items.push(['Disconnect all outputs', () => disconnectDevice(o.device, 'tx')]);
      items.push(['Wire 1:1 from…', () => pickSource(o.device)]);
      items.push(null);
      items.push([o.show === 'used' ? 'Show all channels' : 'Show only connected channels', () => { checkpoint(); o.show = o.show === 'used' ? 'all' : 'used'; changed(); }]);
      items.push([o.wires === 'labels' ? 'Draw wires as lines' : 'Show wires as labels', () => { checkpoint(); o.wires = o.wires === 'labels' ? 'lines' : 'labels'; changed(); }]);
      items.push(null);
    } else items.push(['Edit text…', () => editLabel(o)]);
    items.push(['Copy', doCopy], ['Duplicate', () => doPaste(duplicateSelection())]);
    if (S.sel.objects.size > 1) { items.push(null); items.push(...alignItems()); }
    items.push(null);
    items.push(['Remove from this page', () => deleteSelection()]);
  } else if (hit.kind === 'tag') {
    items.push([`Go to ${hit.el.dataset.dev}`, () => focusDevice(hit.el.dataset.dev)]);
  } else {
    items.push(['Add text label', () => addAnnotation('text', world.x, world.y)]);
    items.push(['Add group box', () => addAnnotation('group', world.x, world.y)]);
    items.push(['Paste', doPaste]);
    items.push(null);
    items.push(['Select all', selectAll]);
    items.push(['Arrange by signal flow', autoArrange]);
    items.push(['Zoom to fit', zoomToFit]);
  }
  openMenu(items, x, y);
}
function hideMenu() { $('#menu').hidden = true; }
function openMenu(items, x, y) {
  const m = $('#menu');
  m.innerHTML = items.map((it, i) => (it ? `<button data-i="${i}"${it[2] === false ? ' disabled' : ''}>${esc(it[0])}</button>` : '<hr>')).join('');
  m.hidden = false;
  m.style.left = `${Math.max(4, Math.min(x, innerWidth - 230))}px`; m.style.top = `${Math.max(4, Math.min(y, innerHeight - m.offsetHeight - 10))}px`;
  m.onclick = (e) => { const b = e.target.closest('button'); if (b && !b.disabled) { hideMenu(); items[b.dataset.i][1](); } };
}
const alignItems = () => {
  const n = S.sel.objects.size;
  const a = (label, how, min = 2) => [label, () => { if (!alignSelection(how)) toast(`Select at least ${min} objects`); }, n >= min];
  return [a('Align left edges', 'left'), a('Align right edges', 'right'), a('Align top edges', 'top'), a('Align bottom edges', 'bottom'),
    a('Align horizontal centers', 'hcenter'), a('Align vertical centers', 'vcenter'), a('Distribute horizontally', 'dist-h', 3), a('Distribute vertically', 'dist-v', 3)];
};
function showMoreMenu() {
  const r = document.querySelector('[data-cmd="more"]').getBoundingClientRect();
  const has = S.sel.objects.size > 0;
  openMenu([
    ['Copy  (Ctrl+C)', doCopy, has], ['Paste  (Ctrl+V)', doPaste], ['Duplicate  (Ctrl+D)', () => doPaste(duplicateSelection()), has], null,
    ...alignItems(), null,
    ['New page', addPage], ['Export page as SVG…', exportSVG], ['Print page…  (Ctrl+P)', printPage],
  ], r.left, r.bottom + 4);
}
function doCopy() { const n = copySelection(); if (n) toast(`Copied ${n} object${n === 1 ? '' : 's'}`); }
function doPaste(res) {
  const r = res || pasteClipboard();
  if (r.skipped) toast(`${r.skipped} device${r.skipped === 1 ? ' is' : 's are'} already on this page and ${r.skipped === 1 ? 'was' : 'were'} skipped`);
  else if (!r.pasted && !res) toast('Nothing to paste');
}
const pageFileName = () => `${S.design.name} - ${S.design.pages[S.design.page].name}`.replace(/[^\w\- ]+/g, '_');
async function exportSVG() {
  if (S.view !== 'canvas') setView('canvas');
  const svgText = pageSVG();
  if (window.PatchbayNative?.saveText) {
    try { const p = await window.PatchbayNative.saveText(svgText, pageFileName(), 'svg', 'SVG image'); if (p) toast(`Exported ${p}`); }
    catch (err) { toast(String(err), 'error'); }
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([svgText], { type: 'image/svg+xml' }));
  a.download = `${pageFileName()}.svg`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast('Page exported as SVG');
}
function printPage() {
  if (S.view !== 'canvas') setView('canvas');
  const host = $('#print-host');
  host.innerHTML = pageSVG().replace(/^<\?xml[^>]*>\s*/, '');
  const el = host.querySelector('svg'); el.removeAttribute('width'); el.removeAttribute('height');
  setTimeout(() => { window.print(); }, 50);
}
window.addEventListener('afterprint', () => { $('#print-host').innerHTML = ''; });

// ---------- page tabs ----------
function renderPageTabs() {
  const host = $('#page-tabs'); if (!host) return;
  host.innerHTML = S.design.pages.map((p, i) => `<button class="ptab${i === S.design.page ? ' active' : ''}" data-page="${i}" title="Double-click to rename, right-click for more">${esc(p.name)}<span class="pcount">${p.objects.filter((o) => o.type === 'device').length}</span></button>`).join('')
    + `<button class="ptab add" data-cmd="add-page" title="Add page">+</button>`;
}
$('#page-tabs').addEventListener('click', (e) => { const b = e.target.closest('[data-page]'); if (b) switchPage(Number(b.dataset.page)); });
$('#page-tabs').addEventListener('dblclick', (e) => { const b = e.target.closest('[data-page]'); if (b) renamePage(Number(b.dataset.page)); });
$('#page-tabs').addEventListener('contextmenu', (e) => {
  const b = e.target.closest('[data-page]'); if (!b) return;
  e.preventDefault();
  const i = Number(b.dataset.page), n = S.design.pages.length;
  openMenu([
    ['Rename page…', () => renamePage(i)],
    ['Move left', () => movePage(i, -1), i > 0], ['Move right', () => movePage(i, 1), i < n - 1], null,
    ['Delete page', () => {
      const cnt = S.design.pages[i].objects.length;
      if (cnt && !confirm(`Delete page "${S.design.pages[i].name}" and its ${cnt} object(s)? Routing is not changed.`)) return;
      deletePage(i);
    }, n > 1],
  ], e.clientX, e.clientY - 10);
});
function renamePage(i) {
  const p = S.design.pages[i];
  modal(`<h3>Rename page</h3><label>Name<input id="pg-name" value="${esc(p.name)}" maxlength="40"></label>`, 'Rename', () => {
    const v = $('#pg-name').value.trim(); if (!v) return;
    checkpoint(); p.name = v; changed();
  });
}
document.addEventListener('mousedown', (e) => { if (!e.target.closest('#menu')) hideMenu(); });

/** Quick 1:1 patch of all channels from a chosen source device into this device's inputs. */
function pickSource(rxName) {
  const rx = deviceInfo(rxName);
  const sources = [...new Set([...S.net.devices.map((d) => d.name), ...placedDeviceNames()])].map(deviceInfo).filter((d) => d.tx.length);
  modal(`<h3>Wire 1:1 into ${esc(rxName)}</h3>
    <label>Source device<select id="pk-dev">${sources.map((d) => `<option>${esc(d.name)}</option>`).join('')}</select></label>
    <div class="row2"><label>First source channel<input id="pk-tx" type="number" value="1" min="1"></label><label>First input<input id="pk-rx" type="number" value="1" min="1"></label></div>
    <label>Channel count<input id="pk-n" type="number" value="${Math.min(rx.rx.length, 8)}" min="1"></label>`,
  'Wire', () => {
    const tx = deviceInfo($('#pk-dev').value);
    const t0 = Number($('#pk-tx').value) - 1, r0 = Number($('#pk-rx').value) - 1, n = Number($('#pk-n').value);
    const changes = [];
    for (let i = 0; i < n; i++) { const tc = tx.tx[t0 + i], rc = rx.rx[r0 + i]; if (tc && rc) changes.push({ rxDevice: rxName, rxChannel: rc.num, txDevice: tx.name, txChannel: tc.name }); }
    applyRoutes(changes); toast(`${changes.length} route(s) made`);
  });
}

function editLabel(o) {
  const field = o.type === 'text' ? 'text' : 'label';
  modal(`<h3>${o.type === 'device' ? 'Canvas label for ' + esc(o.device) : 'Edit ' + (o.type === 'text' ? 'text' : 'group label')}</h3>
    <input id="lbl" value="${esc(o[field] || '')}" placeholder="${esc(o.device || '')}">
    ${o.type === 'device' ? '<p class="muted">The label only changes how the object appears in this design. The Dante device name on the network is not changed.</p>' : ''}`,
  'OK', () => { checkpoint(); o[field] = $('#lbl').value; changed(); });
  setTimeout(() => { $('#lbl').focus(); $('#lbl').select(); }, 0);
}

function modal(html, okText, onOk) {
  const m = $('#modal');
  m.innerHTML = `<div class="dialog">${html}<div class="actions"><button data-m="cancel">Cancel</button>${okText ? `<button class="primary" data-m="ok">${esc(okText)}</button>` : ''}</div></div>`;
  m.hidden = false;
  const close = () => { m.hidden = true; m.innerHTML = ''; document.removeEventListener('keydown', key, true); };
  const key = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } if (e.key === 'Enter' && e.target.tagName !== 'TEXTAREA') { e.preventDefault(); e.stopPropagation(); onOk && onOk(); close(); } };
  document.addEventListener('keydown', key, true);
  m.onclick = (e) => { const b = e.target.closest('[data-m]'); if (!b) return; if (b.dataset.m === 'ok' && onOk && onOk() === false) return; close(); };
}

// ---------- routing snapshots ----------
/** Current routing of one receive channel: the network in Live mode, the design in Offline mode. */
function currentRoute(dev, num) {
  if (S.mode === 'live') { const r = liveRoute(dev, num); return r ? { txDevice: r.txDevice, txChannel: r.txChannel } : null; }
  const r = S.design.routes[rkey(dev, num)]; return r ? { txDevice: r.txDevice, txChannel: r.txChannel } : null;
}
function captureRoutes(devices) {
  const routes = {};
  for (const name of devices) for (const c of deviceInfo(name).rx) routes[rkey(name, c.num)] = currentRoute(name, c.num);
  return routes;
}
function renderSnapshots() {
  const host = $('#snap-list'); if (!host) return;
  const list = S.design.snapshots || [];
  host.innerHTML = list.length ? list.map((sn, i) => `<li data-snap="${i}" title="Click to review and recall">
      <span class="ico">◉</span><span class="sn-name">${esc(sn.name)}<small>${sn.devices.length} device${sn.devices.length === 1 ? '' : 's'} · ${Object.values(sn.routes).filter(Boolean).length} routes · ${new Date(sn.created).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}</small></span>
      <button class="sn-more" data-snapmenu="${i}" title="More">⋯</button></li>`).join('')
    : '<li class="muted-row">No snapshots yet</li>';
}
function saveSnapshotDialog() {
  const all = [...placedDeviceNames()], page = [...pageDeviceNames()];
  if (!all.length) { toast('Place devices in the design first: a snapshot stores the routing of placed devices'); return; }
  const n = (S.design.snapshots || []).length + 1;
  modal(`<h3>Save routing snapshot</h3>
    <label>Name<input id="sn-name" value="Snapshot ${n}" maxlength="60"></label>
    <label>Devices<select id="sn-scope">
      <option value="all">All devices in the design (${all.length})</option>
      <option value="page"${page.length ? '' : ' disabled'}>Devices on this page — ${esc(S.design.pages[S.design.page].name)} (${page.length})</option>
    </select></label>
    <p class="muted">Stores which source feeds every receive channel of those devices${S.mode === 'live' ? ', as it is on the network now' : ', as it is in this offline design'}. Recalling it later shows the changes before anything is sent.</p>`,
  'Save', () => {
    const name = $('#sn-name').value.trim() || `Snapshot ${n}`;
    const devices = $('#sn-scope').value === 'page' ? page : all;
    checkpoint();
    S.design.snapshots.push({ id: uid(), name, created: Date.now(), devices, routes: captureRoutes(devices) });
    changed(); toast(`Snapshot “${name}” saved`);
  });
}
function snapshotChanges(sn) {
  const changes = [], offline = new Set();
  for (const [k, want] of Object.entries(sn.routes)) {
    const [dev, num] = splitKey(k);
    if (S.mode === 'live' && !netDevice(dev)?.online) { offline.add(dev); continue; }
    if (!deviceInfo(dev).rx.some((c) => c.num === num)) continue;
    const have = currentRoute(dev, num);
    if ((want?.txDevice || null) !== (have?.txDevice || null) || (want?.txChannel || null) !== (have?.txChannel || null)) {
      changes.push({ rxDevice: dev, rxChannel: num, rxName: deviceInfo(dev).rx.find((c) => c.num === num)?.name || '', txDevice: want?.txDevice || null, txChannel: want?.txChannel || null, from: have });
    }
  }
  return { changes, offline: [...offline] };
}
function recallSnapshot(i) {
  const sn = S.design.snapshots[i]; if (!sn) return;
  if (S.mode === 'live' && S.net.readOnly) { toast(READ_ONLY_MSG, 'error'); return; }
  const { changes, offline } = snapshotChanges(sn);
  if (!changes.length) { toast(offline.length ? `Nothing to change on online devices. Not online: ${offline.join(', ')}` : `Routing already matches “${sn.name}”`); return; }
  const rows = changes.map((c) => `<tr><td>${esc(c.rxDevice)} · ${c.rxChannel} ${esc(c.rxName)}</td><td class="muted">${c.from ? esc(`${c.from.txChannel}@${c.from.txDevice}`) : '—'}</td><td>→</td><td>${c.txDevice ? esc(`${c.txChannel}@${c.txDevice}`) : '<i>clear</i>'}</td></tr>`).join('');
  const where = S.mode === 'live' ? 'on the network now' : 'in this offline design (use Send to network afterwards)';
  modal(`<h3>Recall “${esc(sn.name)}”</h3>
    <p>${changes.length} receive channel(s) on ${new Set(changes.map((c) => c.rxDevice)).size} device(s) will change ${where}.</p>
    ${offline.length ? `<p class="warn">Skipped (not online): ${offline.map(esc).join(', ')}</p>` : ''}
    <div class="difftab"><table><tr><th>Receiver</th><th>Now</th><th></th><th>Snapshot</th></tr>${rows}</table></div>`,
  S.mode === 'live' ? 'Recall to network' : 'Recall into design', () => {
    applyRoutes(changes.map(({ rxDevice, rxChannel, txDevice, txChannel }) => ({ rxDevice, rxChannel, txDevice, txChannel })));
    toast(`Recalled “${sn.name}”: ${changes.length} change(s)`);
  });
}
function snapshotMenu(i, x, y) {
  const sn = S.design.snapshots[i];
  openMenu([
    ['Review and recall…', () => recallSnapshot(i)],
    ['Update with current routing', () => {
      if (!confirm(`Replace the routing stored in “${sn.name}” with the current routing of its ${sn.devices.length} device(s)?`)) return;
      checkpoint(); sn.routes = captureRoutes(sn.devices); sn.created = Date.now(); changed(); toast(`“${sn.name}” updated`);
    }],
    ['Rename…', () => modal(`<h3>Rename snapshot</h3><label>Name<input id="sn-name" value="${esc(sn.name)}" maxlength="60"></label>`, 'Rename', () => {
      const v = $('#sn-name').value.trim(); if (v) { checkpoint(); sn.name = v; changed(); }
    })],
    null,
    ['Delete snapshot', () => { if (confirm(`Delete snapshot “${sn.name}”? The network is not changed.`)) { checkpoint(); S.design.snapshots.splice(i, 1); changed(); } }],
  ], x, y);
}
$('#snap-list').addEventListener('click', (e) => {
  const m = e.target.closest('[data-snapmenu]');
  if (m) { const r = m.getBoundingClientRect(); snapshotMenu(Number(m.dataset.snapmenu), r.left, r.bottom + 2); return; }
  const li = e.target.closest('[data-snap]'); if (li) recallSnapshot(Number(li.dataset.snap));
});
$('#snap-list').addEventListener('contextmenu', (e) => { const li = e.target.closest('[data-snap]'); if (li) { e.preventDefault(); snapshotMenu(Number(li.dataset.snap), e.clientX, e.clientY); } });

// ---------- send (compile) ----------
function showSendDialog() {
  if (S.net.readOnly) { toast(READ_ONLY_MSG, 'error'); return; }
  const diff = computeDiff();
  const skipped = [...placedDeviceNames()].filter((n) => !netDevice(n)?.online);
  if (!diff.length) { toast(skipped.length ? `Nothing to send. ${skipped.length} device(s) in the design are not online.` : 'Network already matches the design'); return; }
  const rows = diff.map((c) => `<tr><td>${esc(c.rxDevice)} · ${c.rxChannel} ${esc(c.rxName)}</td><td class="muted">${c.from ? esc(`${c.from.txChannel}@${c.from.txDevice}`) : '—'}</td><td>→</td><td>${c.txDevice ? esc(`${c.txChannel}@${c.txDevice}`) : '<i>clear</i>'}</td></tr>`).join('');
  modal(`<h3>Send design to network</h3>
    <p>${diff.length} receive channel(s) will change on ${new Set(diff.map((c) => c.rxDevice)).size} device(s).</p>
    ${skipped.length ? `<p class="warn">Skipped (not online): ${skipped.map(esc).join(', ')}</p>` : ''}
    <div class="difftab"><table><tr><th>Receiver</th><th>Now</th><th></th><th>Design</th></tr>${rows}</table></div>`,
  'Send', () => {
    sendChanges(diff.map(({ rxDevice, rxChannel, txDevice, txChannel }) => ({ rxDevice, rxChannel, txDevice, txChannel }))).then((r) => {
      const bad = (r.results || []).filter((x) => !x.ok);
      toast(bad.length ? `${bad.length} change(s) failed — see event log` : `Sent ${r.results.length} change(s)`, bad.length ? 'error' : 'info');
    });
  });
}

// ---------- files ----------
async function saveFile() {
  const fname = S.design.name.replace(/[^\w\- ]+/g, '_') || 'design';
  if (window.PatchbayNative) {
    try { const p = await window.PatchbayNative.save(JSON.stringify(S.design, null, 2), fname); if (p) toast(`Saved ${p}`); }
    catch (err) { toast(String(err), 'error'); }
    return;
  }
  const blob = new Blob([JSON.stringify(S.design, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${S.design.name.replace(/[^\w\- ]+/g, '_') || 'design'}.pbd.json`;
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast('Design saved');
}
async function openDesign() {
  // Browser, and Android (no native open dialog): the web file picker.
  if (!window.PatchbayNative || window.PatchbayNative.mobile) { $('#file-input').click(); return; }
  try { const t = await window.PatchbayNative.open(); if (t) loadDesignText(t); }
  catch (err) { toast(String(err), 'error'); }
}
function openFile(e) {
  const f = e.target.files[0]; if (!f) return;
  f.text().then(loadDesignText);
  e.target.value = '';
}
function loadDesignText(t) {
  {
    try {
      loadDesign(JSON.parse(t));
      if (S.mode === 'live') {
        // Opening a design while live would silently overwrite the network — switch to offline so the user can review & Send.
        S.mode = 'offline'; localStorage.setItem('patchbay.mode', 'offline'); document.body.classList.add('offline');
        toast('Opened in Offline mode — review, then "Send to network" to apply');
      }
      changed(); setTimeout(zoomToFit, 0);
    } catch (err) { toast(err.message, 'error'); }
  }
}

// ---------- desktop: network settings ----------
async function showSettings() {
  if (!window.PatchbayNative) return;
  const s = await window.PatchbayNative.getSettings();
  const ifs = S.net.interfaces || [];
  modal(`<h3>Network settings</h3>
    <label><input type="checkbox" id="set-dante" ${s.dante ? 'checked' : ''} style="display:inline;width:auto"> Discover and control Dante devices</label>
    <label>Network interface for Dante
      <select id="set-iface"><option value="">All interfaces</option>${ifs.map((i) => `<option value="${esc(i.address)}" ${s.iface === i.address || s.iface === i.ifname ? 'selected' : ''}>${esc(i.ifname)} — ${esc(i.address)}</option>`).join('')}</select></label>
    <label><input type="checkbox" id="set-sim" ${s.simulator ? 'checked' : ''} style="display:inline;width:auto"> Add simulated demo devices</label>
    <label><input type="checkbox" id="set-ro" ${s.readOnly ? 'checked' : ''} style="display:inline;width:auto"> Read-only mode: watch the network but never change routing or names</label>
    <p class="muted">Patchbay restarts to apply these settings. Your design is kept.</p>
    <h4>Troubleshooting</h4>
    <p class="muted">Saves a file with the device list, event log and the last few thousand control packets and discovery records. Send it along when something doesn't work on a real network.</p>
    <button class="wide" id="set-diag">Export diagnostics…</button>`,
  'Save & restart', () => {
    const apply = () => window.PatchbayNative.setSettings({ dante: $('#set-dante').checked, simulator: $('#set-sim').checked, iface: $('#set-iface').value || null, readOnly: $('#set-ro').checked })
      .catch((err) => toast(String(err), 'error'));
    // A mobile app cannot restart itself: it closes, and the user opens it again.
    if (window.PatchbayNative.mobile) setTimeout(() => modal('<h3>Settings saved</h3><p>Patchbay will now close. Open it again to use the new settings.</p>', 'Close Patchbay', apply), 0);
    else apply();
  });
  $('#set-diag').addEventListener('click', async () => {
    try { const p = await window.PatchbayNative.exportDiagnostics(S.design); if (p) toast(`Diagnostics saved to ${p}`); }
    catch (err) { toast(String(err), 'error'); }
  });
}

// ---------- device settings: renaming on the network ----------
function subscribersOf(device, channel) {
  const out = [];
  for (const d of S.net.devices) for (const c of d.rx) {
    if (c.txDevice === device && (channel == null || c.txChannel === channel) && d.name !== device) out.push({ rxDevice: d.name, rxChannel: c.num, txDevice: c.txDevice, txChannel: c.txChannel });
  }
  return out;
}

function renameDeviceDialog(name) {
  const subs = subscribersOf(name);
  const live = netDevice(name)?.driver === 'dante';
  modal(`<h3>Rename ${esc(name)} on the network</h3>
    <label>New device name<input id="rn-name" value="${esc(name)}" maxlength="31"></label>
    <p class="muted">Letters, digits and hyphens, up to 31 characters.</p>
    ${subs.length ? `<label><input type="checkbox" id="rn-fix" checked style="display:inline;width:auto"> Re-point ${subs.length} subscription(s) on other devices that listen to ${esc(name)}</label>
    <p class="muted">Dante finds sources by name, so receivers subscribed to the old name stop receiving audio unless they are updated.</p>` : ''}
    ${live ? '<p class="warn">Experimental on real hardware: the rename command layout has not been verified against Audinate devices. Try it on a bench device first.</p>' : ''}`,
  'Rename', () => {
    const next = $('#rn-name').value.trim();
    const fix = !!$('#rn-fix')?.checked;
    if (!next || next === name) return;
    api('/api/rename-device', { old: name, new: next }).then(async () => {
      renameDeviceInDesign(name, next);
      if (propsDevice === name) propsDevice = next;
      changed();
      if (fix && subs.length) {
        const r = await sendChanges(subs.map((c) => ({ ...c, txDevice: next })));
        toast(`Renamed to ${next}; re-pointed ${(r.results || []).filter((x) => x.ok).length}/${subs.length} subscription(s)`);
      } else toast(`Renamed to ${next}`);
    }).catch((err) => toast(err.message, 'error'));
  });
  setTimeout(() => { $('#rn-name').focus(); $('#rn-name').select(); }, 0);
}

function renameChannelDialog(device, side, num) {
  const d = deviceInfo(device);
  const ch = (side === 'rx' ? d.rx : d.tx).find((c) => c.num === num);
  if (!ch) return;
  const subs = side === 'tx' ? subscribersOf(device, ch.name) : [];
  const live = d.driver === 'dante';
  modal(`<h3>Rename ${side === 'rx' ? 'receive' : 'transmit'} channel ${num} on ${esc(device)}</h3>
    <label>New channel name<input id="rn-name" value="${esc(ch.name)}" maxlength="31"></label>
    <p class="muted">Up to 31 characters; no '=', '.' or '@'.</p>
    ${subs.length ? `<label><input type="checkbox" id="rn-fix" checked style="display:inline;width:auto"> Re-point ${subs.length} subscription(s) that use “${esc(ch.name)}”</label>` : ''}
    ${live ? '<p class="warn">Experimental on real hardware: the rename command layout has not been verified against Audinate devices.</p>' : ''}`,
  'Rename', () => {
    const next = $('#rn-name').value.trim();
    const fix = !!$('#rn-fix')?.checked;
    if (!next || next === ch.name) return;
    api('/api/rename-channel', { device, side, num, name: next }).then(async () => {
      if (side === 'tx') { renameTxChannelInDesign(device, ch.name, next); changed(); }
      if (fix && subs.length) {
        const r = await sendChanges(subs.map((c) => ({ ...c, txChannel: next })));
        toast(`Renamed; re-pointed ${(r.results || []).filter((x) => x.ok).length}/${subs.length} subscription(s)`);
      } else toast(`Renamed channel to ${next}`);
    }).catch((err) => toast(err.message, 'error'));
  });
  setTimeout(() => { $('#rn-name').focus(); $('#rn-name').select(); }, 0);
}

// ---------- log ----------
function renderLog() {
  const l = $('#log'); if (l.hidden) return;
  l.innerHTML = S.logs.slice(-200).reverse().map((x) => `<div class="${x.level}"><time>${new Date(x.t).toLocaleTimeString()}</time>${esc(x.msg)}</div>`).join('');
}

// ---------- keyboard ----------
window.addEventListener('keydown', (e) => {
  if (/INPUT|TEXTAREA|SELECT/.test(e.target.tagName) || !$('#modal').hidden) return;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); saveFile(); }
  else if (mod && e.key.toLowerCase() === 'o') { e.preventDefault(); openDesign(); }
  else if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
  else if (mod && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) { e.preventDefault(); redo(); }
  else if (mod && e.key.toLowerCase() === 'a' && S.view === 'canvas') { e.preventDefault(); selectAll(); }
  else if (mod && e.key.toLowerCase() === 'c' && S.view === 'canvas') { if (S.sel.objects.size) { e.preventDefault(); doCopy(); } }
  else if (mod && e.key.toLowerCase() === 'v' && S.view === 'canvas') { e.preventDefault(); doPaste(); }
  else if (mod && e.key.toLowerCase() === 'd' && S.view === 'canvas') { e.preventDefault(); if (S.sel.objects.size) doPaste(duplicateSelection()); }
  else if (mod && e.key.toLowerCase() === 'p') { e.preventDefault(); printPage(); }
  else if (mod && e.key === 'PageDown') { e.preventDefault(); switchPage(S.design.page + 1); }
  else if (mod && e.key === 'PageUp') { e.preventDefault(); switchPage(S.design.page - 1); }
  else if ((e.key === 'Delete' || e.key === 'Backspace') && S.view === 'canvas') { e.preventDefault(); deleteSelection(); }
  else if (e.key === 'Escape') { S.sel.objects.clear(); S.sel.wire = null; S.sel.pins = []; hideMenu(); render(); renderProps(); }
  else if (e.key === 'f' && !mod) zoomToFit();
});
window.addEventListener('resize', () => emit('view'));

// ---------- narrow screens (phones, Pi touchscreens): side panels become drawers ----------
function setDrawer(which) {
  document.body.classList.toggle('show-left', which === 'left');
  document.body.classList.toggle('show-right', which === 'right');
  $('#scrim').hidden = !which;
}
$('#tg-left').addEventListener('click', () => setDrawer(document.body.classList.contains('show-left') ? null : 'left'));
$('#tg-right').addEventListener('click', () => setDrawer(document.body.classList.contains('show-right') ? null : 'right'));
$('#scrim').addEventListener('click', () => setDrawer(null));
// placing a device from the list closes the drawer so you can see it
$('#dev-list').addEventListener('dblclick', () => setDrawer(null));
