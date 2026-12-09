// App shell: toolbar, object browser, properties, menus, network sync, files.
import { S, on, emit, api, changed, checkpoint, undo, redo, newDesign, loadDesign, computeDiff, sendChanges, deviceInfo, netDevice, placedDeviceNames, effectiveRoutes, splitKey, rkey, applyRoutes, toast, READ_ONLY_MSG, renameDeviceInDesign, renameTxChannelInDesign, pageDeviceNames, pageOfDevice, switchPage, addPage, deletePage, movePage, liveRoute, uid, clockOf, clockSummary, leaderName, setConfirmHook, isLocked, setLocked, wireLock, setWireLocked, lockBroken, lockBreakBy, chLabel, setChLabel, PALETTE, deviceColor, setDeviceColor, txKey, splitTxKey, flagName, isFlagRoute, flagOwner, defaultFlagName, setFlagName, flagColor, setFlagColor, flagRoutes, unflagRoutes, removeFlag, flagsOf, pruneFlags, hasSide, opts, setOption, resetOptions, optionChoices } from './state.js';
import { setMeters, meterOf, initCanvas, render, addDevice, addAnnotation, deleteSelection, disconnectPins, disconnectDevice, wireKeysOfPins, seqRuns, bundleInfo, bundleOfWire, isExpanded, toggleBundle, bundlesOn, zoomToFit, zoomBy, autoArrange, flashDevice, selectAll, viewCenter, focusDevice, copySelection, pasteClipboard, duplicateSelection, alignSelection, pageSVG, connectToFlag, focusInfo, openFocus, closeFocus, swapFocus, splitDevice, joinDevice } from './canvas.js';
import { initMatrix, renderMatrix } from './matrix.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let propsDevice = null;
// ---------- boot ----------
try { const saved = JSON.parse(localStorage.getItem('flowpatch.design')); if (saved) loadDesign(saved); } catch (_) {}
S.mode = opts.startMode === 'offline' ? 'offline' : localStorage.getItem('flowpatch.mode') || 'live';
// Basic / Advanced view (per computer, not saved in the design): Basic hides the advanced controls only;
// locks, flags, settings and snapshots made in Advanced still apply.
let uiMode = localStorage.getItem('flowpatch.ui') === 'advanced' ? 'advanced' : 'basic'; // Basic unless this computer chose Advanced
const adv = () => uiMode === 'advanced';
document.body.classList.toggle('basic', !adv());
/** Options that change the page itself: the grid and the mouse wheel hint in How to. */
function applyOptions() {
  document.body.classList.toggle('no-grid', !opts.grid);
  const w = $('#howto-wheel');
  if (w) w.innerHTML = opts.wheel === 'pan' ? '<b>Wheel</b> scrolls, <b>Ctrl+wheel</b> zooms' : '<b>Wheel</b> zooms';
}
applyOptions();
on('options', applyOptions);
window.addEventListener('unhandledrejection', (e) => { if (e.reason instanceof Error) toast(e.reason.message, 'error'); });
initCanvas($('#canvas'));
initMatrix($('#matrix'));
connect();
setMode(S.mode, true);
setView('canvas');

on('render', () => { renderDevList(); renderProps(); renderChrome(); });
on('selection', () => { propsDevice = null; renderProps(true); renderFocusBar(); });
on('focus', renderFocusBar);
on('view', renderChrome);
on('toast', ({ msg, level }) => {
  const t = document.createElement('div'); t.className = `toast ${level}`; t.textContent = msg;
  $('#toasts').append(t); setTimeout(() => t.remove(), 4000);
});
on('status-hint', (s) => { $('#status-hint').textContent = s; });
on('hide-menu', hideMenu);
on('context-menu', showContextMenu);
on('edit-label', editLabel);
on('edit-chlabel', ({ dev, side, num }) => {
  const c = deviceInfo(dev)[side].find((x) => x.num === num); if (!c) return;
  modal(`<h3>Canvas label for ${side === 'rx' ? 'input' : 'output'} ${num} on ${esc(dev)}</h3>
    <input id="lbl" value="${esc(chLabel(dev, side, num))}" placeholder="${esc(c.name)}">
    <p class="muted">Changes how this channel appears in the design only. The channel on the device stays “${esc(c.name)}”. Leave empty to show the device's name.</p>`,
  'OK', () => { checkpoint(); setChLabel(dev, side, num, $('#lbl').value); });
  setTimeout(() => { $('#lbl').focus(); $('#lbl').select(); }, 0);
});
render(); renderDevList(); renderProps(); renderChrome();

// ---------- network ----------
function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('state', (e) => {
    S.net = JSON.parse(e.data);
    for (const d of S.net.devices) {
      if (!d.tx.length && !d.rx.length && S.design.cache[d.name]) continue;
      S.design.cache[d.name] = { model: d.model, ip: d.ip, ...(d.protocol === 'avb' ? { protocol: 'avb' } : {}), tx: d.tx.map(({ num, name }) => ({ num, name })), rx: d.rx.map(({ num, name }) => ({ num, name })) };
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
  const moved = []; // inputs whose source changed
  for (const d of S.net.devices) {
    if (!d.online) continue;
    for (const c of d.rx) {
      const k = rkey(d.name, c.num), was = S.design.routes[k];
      if ((was?.txDevice || null) !== (c.txDevice || null) || (was?.txChannel || null) !== (c.txChannel || null)) moved.push(k);
      if (c.txDevice) S.design.routes[k] = { txDevice: c.txDevice, txChannel: c.txChannel };
      else delete S.design.routes[k];
    }
  }
  return moved;
}

// ---------- toolbar ----------
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-cmd]'); if (!b) return;
  command(b.dataset.cmd);
});
$('#mode-seg').addEventListener('click', (e) => { const b = e.target.closest('[data-mode]'); if (b) setMode(b.dataset.mode); });
$('#ui-seg').addEventListener('click', (e) => { const b = e.target.closest('[data-ui]'); if (b && b.dataset.ui !== uiMode) setUi(b.dataset.ui); });
function setUi(m) {
  uiMode = m === 'basic' ? 'basic' : 'advanced';
  localStorage.setItem('flowpatch.ui', uiMode);
  document.body.classList.toggle('basic', !adv());
  hideMenu(); renderChrome(); renderProps(true);
  toast(adv() ? 'Advanced view: every control is shown' : 'Basic view: advanced controls are hidden. Locks, flags and settings made in Advanced still apply.');
}
$('#view-seg').addEventListener('click', (e) => { const b = e.target.closest('[data-view]'); if (b) setView(b.dataset.view); });
$('#log-toggle').addEventListener('click', () => { const l = $('#log'); l.hidden = !l.hidden; $('#log-toggle').textContent = l.hidden ? 'Event log ▴' : 'Event log ▾'; renderLog(); });
$('#dev-search').addEventListener('input', renderDevList);
$('#file-input').addEventListener('change', openFile);

async function command(c) {
  switch (c) {
    case 'new':
      if ((S.design.pages.some((p) => p.objects.length) || S.design.snapshots.length) && !confirm('Start a new, empty design? Unsaved changes to this design are lost (the network is not changed).')) return;
      { const cache = S.design.cache; loadDesign({ ...newDesign(), cache }); }
      propsDevice = null;
      if (S.mode === 'live') syncDesignFromNetwork();
      changed(); break;
    case 'open': openDesign(); break;
    case 'settings': showSettings(); break;
    case 'options': showOptions(); break;
    case 'save': saveFile(); break;
    case 'undo': undo(); break;
    case 'redo': redo(); break;
    case 'send': showSendDialog(); break;
    case 'retrieve':
      if (!confirm('Replace the routing in this design with the routing currently on the network?')) return;
      { checkpoint(); const moved = syncDesignFromNetwork(); pruneFlags(moved, flagsOf(moved)); changed(); toast('Routing retrieved from network'); } break;
    case 'zoom-in': zoomBy(1.25); break;
    case 'zoom-out': zoomBy(0.8); break;
    case 'fit': zoomToFit(); break;
    case 'arrange': autoArrange(); break;
    case 'expand': expandSelection(); break;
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
  if (S.view !== 'canvas') setView('canvas');
  autoArrange();
}

function setMode(m, silent) {
  if (m === 'live' && S.mode === 'offline' && !silent) {
    const diff = computeDiff();
    if (diff.length && !confirm(`Your offline design has ${diff.length} routing change(s) that are not on the network.\n\nGoing live discards them and shows the network as it is. Use "Send to network" first to keep them.\n\nGo live anyway?`)) return;
  }
  S.mode = m; localStorage.setItem('flowpatch.mode', m);
  if (m === 'live') syncDesignFromNetwork();
  document.body.classList.toggle('offline', m === 'offline');
  changed();
}

function setView(v) {
  if (v !== 'canvas') closeFocus();
  S.view = v; emit('set-view', v);
  $('#canvas').style.display = v === 'canvas' ? '' : 'none';
  $('#matrix').hidden = v !== 'matrix';
  document.body.classList.toggle('view-matrix', v === 'matrix');
  if (v === 'matrix') renderMatrix(); else render();
  renderChrome();
}

function renderChrome() {
  renderPageTabs();
  renderSnapshots();
  renderIssues();
  renderClockChip();
  renderFocusBar();
  document.querySelectorAll('#mode-seg button').forEach((b) => b.classList.toggle('active', b.dataset.mode === S.mode));
  document.querySelectorAll('#ui-seg button').forEach((b) => b.classList.toggle('active', b.dataset.ui === uiMode));
  document.querySelectorAll('#view-seg button').forEach((b) => b.classList.toggle('active', b.dataset.view === S.view));
  $('#zoom-label').textContent = `${Math.round(S.design.view.k * 100)}%`;
  const n = S.mode === 'offline' ? computeDiff().length : 0;
  $('#diff-badge').textContent = n; $('#diff-badge').classList.toggle('zero', !n);
  const online = S.net.devices.filter((d) => d.online).length;
  $('#conn').textContent = S.connected ? `${online} device${online === 1 ? '' : 's'} online · ${S.net.drivers.join(' + ') || '—'}` : 'server disconnected';
  $('#conn').className = `conn ${S.connected ? 'ok' : 'bad'}`;
  $('#status-mode').textContent = S.mode === 'live' ? (S.confirm ? 'LIVE — changes need your confirmation' : 'LIVE — changes apply immediately') : `OFFLINE — ${n} change${n === 1 ? '' : 's'} pending`;
  $('#confirm-toggle').classList.toggle('active', S.confirm);
  $('#confirm-toggle').title = S.confirm ? 'Confirmation mode is ON: every live routing change is shown for your approval before it is sent. Click to turn off.' : 'Confirmation mode is off: live routing changes are sent immediately. Click to require confirmation.';
  $('#status-mode').className = S.mode === 'live' ? 'live' : 'off';
  $('#ro-badge').hidden = !S.net.readOnly;
  $('#empty-hint').hidden = !(S.view === 'canvas' && !S.design.objects.length);
  const sel = S.sel.objects.size ? `${S.sel.objects.size} object(s) selected` : S.sel.pins.length ? `${S.sel.pins.length} node(s) selected — drag one to wire them all` : S.sel.wire ? '1 wire selected' : '';
  $('#status-sel').textContent = sel;
  document.title = `${S.design.name} — FlowPatch`;
}

// ---------- clock badges ----------
function clockBadge(d) {
  if (d.protocol === 'avb') return `<span class="clk avb" title="${d.avb?.milan ? 'Milan AVB device' : 'AVB device'}: FlowPatch shows its connections but doesn't change them yet">${d.avb?.milan ? 'Milan' : 'AVB'}</span>`;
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
  if (!s.listening) { text = 'Clock: not monitored'; cls = 'muted'; title = 'FlowPatch could not listen for clock (PTP) messages. See the event log.'; }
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
    ${!s.listening ? '<p class="warn">FlowPatch could not listen for clock (PTP) messages, so roles below may be missing. See the event log.</p>' : ''}
    ${s.split ? `<p class="warn">More than one Dante clock leader: ${s.split.map((l) => esc(leaderName(l))).join(', ')}. Devices following different leaders will drift apart. Check cabling, VLANs and switch settings.</p>` : ''}
    <div class="difftab"><table class="clocktab"><tr><th>Device</th><th>Role</th><th>Preferred Leader</th><th>Clock ID</th><th>PTP</th><th></th></tr>
    ${rows.map(({ d, c }) => `<tr><td>${esc(d.name)}</td><td>${c ? (c.role === 'leader' ? '<b>Leader</b>' : 'Follower') : '<span class="muted">not heard</span>'}</td><td>${prefText(d, c)}</td><td class="muted">${esc(c?.clockId || '')}</td><td class="muted">${c ? (c.ptpVersion === 1 ? 'v1 (Dante)' : `v2 (AES67) d${esc(c.domain)}`) : ''}</td>
      <td>${d.preferredLeader === true ? `<button class="mini" data-clk="clear" data-dev="${esc(d.name)}">Clear</button>` : `<button class="mini" data-clk="lead" data-dev="${esc(d.name)}" title="Set Preferred Leader on this device and clear it elsewhere">★ Make leader</button>`}</td></tr>`).join('')}
    ${extra.map((l) => `<tr><td>${esc(l.ip)} <span class="muted">(not a discovered device)</span></td><td><b>Leader</b></td><td>${l.info.preferred ? '★ yes' : 'no'}</td><td class="muted">${esc(l.info.clockId)}</td><td class="muted">v${l.info.ptpVersion}</td><td></td></tr>`).join('')}
    </table></div>
    <p class="muted">Roles come from listening to clock (PTP) traffic. <b>Make leader</b> sets Dante's <i>Preferred Leader</i> on that device and clears it on the others, so the election picks it (among several preferred devices, the lowest MAC address wins). Followers appear once they have sent a delay request, which can take up to a minute after start-up.</p>`, null);
}
const prefText = (d, c) => (d.preferredLeader === true ? '★ set' : d.preferredLeader === false ? 'off' : c?.role === 'leader' ? (c.preferred ? '★ set' : 'off') : '<span class="muted">unknown</span>');

// ---------- choosing the clock leader (Dante "Preferred Leader") ----------
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-clk]'); if (!b) return;
  if (b.dataset.clk === 'lead') chooseLeader(b.dataset.dev);
  else setPreferred(b.dataset.dev, false);
});
async function setPreferred(name, on, quiet) {
  try {
    const r = await api('/api/clock-preferred', { name, on });
    if (!quiet) toast(r.verified ? `${on ? 'Set' : 'Cleared'} Preferred Leader on ${name}` : `Sent to ${name}, but it did not confirm the change. Watch the clock status.`, r.verified ? 'info' : 'error');
    return r;
  } catch (err) { toast(`${name}: ${err.message}`, 'error'); return null; }
}
function chooseLeader(name) {
  if (S.net.readOnly) { toast(READ_ONLY_MSG, 'error'); return; }
  const d = netDevice(name);
  const others = S.net.devices.filter((x) => x.online && x.name !== name && x.preferredLeader === true).map((x) => x.name);
  const dante = d?.driver === 'dante';
  modal(`<h3>Make ${esc(name)} the clock leader?</h3>
    <p>Sets <b>Preferred Leader</b> on ${esc(name)}${others.length ? ` and clears it on ${others.map(esc).join(', ')}` : ''}. Every device then re-synchronises to the new leader: <b>expect a short audio dropout</b>.</p>
    ${S.net.devices.some((x) => x.online && x.preferredLeader == null) ? '<p class="muted">Some devices did not report their Preferred Leader setting. If one of them has it set, the election may still pick it.</p>' : ''}
    ${dante ? '<p class="warn">Experimental on real hardware: this clock-settings command follows the open-source netaudio project and has not been verified on your devices yet. FlowPatch reads the setting back to confirm it.</p>' : ''}`,
  'Make leader', async () => {
    const r = await setPreferred(name, true, true);
    if (!r) return;
    for (const o of others) await setPreferred(o, false, true);
    toast(r.verified ? `${name} is now Preferred Leader. The clock election takes a few seconds.` : `Sent to ${name}, but it did not confirm the change. Watch the clock status.`, r.verified ? 'info' : 'error');
  });
}

// ---------- device settings: sample rate, encoding, latency, identify, reboot ----------
// On real Dante devices these follow the open-source netaudio project and are experimental until verified;
// FlowPatch reads sample rate, encoding and latency back from the device's announcement after a change.
const SAMPLE_RATES = [44100, 48000, 88200, 96000, 176400, 192000], ENCODINGS = [16, 24, 32], LATENCIES = [0.15, 0.25, 0.5, 1, 2, 5];
const settable = (d) => !!d && d.present !== false && d.online && d.protocol !== 'avb' && (d.driver === 'dante' || d.driver === 'sim');
const EXPERIMENTAL = '<p class="warn">Experimental on real hardware: this command follows the open-source netaudio project and has not been verified on your devices yet.</p>';
const settingText = (setting, v) => (setting === 'sampleRate' ? `${v / 1000} kHz` : setting === 'encoding' ? `${v}-bit PCM` : `${v} ms`);
function settingsHtml(name, d) {
  if (!adv()) return `<div class="btnrow"><button data-pcmd="identify" data-dev="${esc(name)}" title="Flash the device's LEDs so you can find it">Identify</button></div>`;
  const why = S.net.readOnly ? 'Read-only mode is on' : isLocked(name) ? 'Unlock the device to change its settings' : '';
  const sel = (setting, list, cur) => {
    const vals = cur != null && !list.includes(cur) ? [...list, cur].sort((a, b) => a - b) : list;
    return `<select data-dset="${setting}" data-dev="${esc(name)}"${why ? ` disabled title="${why}"` : ''}>${cur == null ? '<option value="" selected>unknown</option>' : ''}${vals.map((v) => `<option value="${v}"${v === cur ? ' selected' : ''}>${settingText(setting, v)}</option>`).join('')}</select>`;
  };
  const lat = d.latencyMs != null ? +d.latencyMs.toFixed(3) : null;
  return `<h4>Device settings${d.driver === 'dante' ? ' <span class="exp" title="Follows the open-source netaudio project; not yet verified on real devices">experimental</span>' : ''}</h4>
    <label>Sample rate${sel('sampleRate', SAMPLE_RATES, d.sampleRate)}</label>
    <label>Encoding${sel('encoding', ENCODINGS, d.encoding)}</label>
    <label>Latency${sel('latency', LATENCIES, lat)}</label>
    <div class="btnrow"><button data-pcmd="identify" data-dev="${esc(name)}" title="Flash the device's LEDs so you can find it">Identify</button><button data-pcmd="reboot" data-dev="${esc(name)}"${why ? ` disabled title="${why}"` : ''}>Reboot…</button></div>`;
}
function confirmSetting(name, setting, value) {
  const d = netDevice(name); if (!d) return;
  const shown = settingText(setting, value);
  const label = { sampleRate: 'sample rate', encoding: 'encoding', latency: 'latency' }[setting];
  // devices wired to or from this one that run at another sample rate
  const peers = new Set();
  for (const [k, r] of effectiveRoutes()) { const rx = splitKey(k)[0]; if (rx === name) peers.add(r.txDevice); else if (r.txDevice === name) peers.add(rx); }
  const off = setting === 'sampleRate' ? [...peers].map(netDevice).filter((p) => p && p.sampleRate && p.sampleRate !== value) : [];
  const effect = {
    sampleRate: `Devices can only exchange audio at the same sample rate, so subscriptions between ${esc(name)} and devices at another rate stop working. Audio through ${esc(name)} drops out while it changes, and some devices restart.`,
    encoding: `Subscriptions with devices that can't use this encoding may stop working. Audio through ${esc(name)} may drop out briefly.`,
    latency: `This is how long ${esc(name)} waits for audio it receives. Too low for the network causes clicks and dropouts. Audio may drop out briefly while it changes.`,
  }[setting];
  modal(`<h3>Change the ${label} of ${esc(name)} to ${shown}?</h3><p>${effect}</p>
    ${off.length ? `<p class="warn">Connected to devices at another sample rate: ${off.map((p) => `${esc(p.name)} (${p.sampleRate / 1000} kHz)`).join(', ')}.</p>` : ''}
    ${d.driver === 'dante' ? `${EXPERIMENTAL}<p class="muted">FlowPatch then waits a few seconds for ${esc(name)} to announce the new value.</p>` : ''}`,
  'Change', async () => {
    if (d.driver === 'dante') toast(`Changing the ${label} of ${name}…`);
    try {
      const r = await api('/api/device-setting', { name, setting, value });
      toast(r.verified ? `${name}: ${label} is now ${shown}` : `Sent to ${name}, but it has not reported the new ${label}. Check the device.`, r.verified ? 'info' : 'error');
    } catch (err) { toast(`${name}: ${err.message}`, 'error'); }
    renderProps();
  }, () => renderProps());
}
async function identifyDevice(name) {
  flashDevice(name);
  try {
    await api('/api/device-action', { name, action: 'identify' });
    toast(netDevice(name)?.driver === 'sim' ? `${name} is simulated: its block flashes on the canvas` : `Identify sent: ${name}'s LEDs should flash for a few seconds`);
  } catch (err) { toast(`${name}: ${err.message}`, 'error'); }
}
function rebootDialog(name) {
  const d = netDevice(name); if (!d) return;
  modal(`<h3>Reboot ${esc(name)}?</h3>
    <p>Audio to and from ${esc(name)} stops until it has restarted, usually within a minute. Its settings and subscriptions are kept.</p>
    ${d.driver === 'dante' ? EXPERIMENTAL : ''}`,
  'Reboot', async () => {
    try { await api('/api/device-action', { name, action: 'reboot' }); toast(`Reboot sent to ${name}`); }
    catch (err) { toast(`${name}: ${err.message}`, 'error'); }
  });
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
      <span class="dn">${isLocked(d.name) ? '<span class="lk" title="Locked">🔒</span>' : ''}${esc(d.name)}<small>${clockBadge(d)}${esc(d.model || d.ip || '')}</small></span>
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

function renderProps(force) {
  const el = $('#props');
  const a = document.activeElement;
  if (force !== true && el.contains(a) && a.matches('input:not([type=checkbox]):not([type=button]), textarea, select')) return;
  let sel = [...S.sel.objects].map((id) => S.design.objects.find((o) => o.id === id)).filter(Boolean);
  if (S.sel.wire) return void (el.innerHTML = wireProps(S.sel.wire));
  if (sel.length === 2 && sel.every((o) => o.type === 'device' && o.device === sel[0].device)) sel = [sel[0]]; // both halves of a split device
  if (sel.length > 1) {
    const two = sel.length === 2 && selectedDeviceIds().length === 2;
    return void (el.innerHTML = `<p class="muted">${sel.length} objects selected.</p>${focusInfo() ? '' : `${two ? '<button class="wide primary" data-pcmd="expand" title="Both devices side by side, large, with every channel. Esc closes it.">⤢ Expanded view</button>' : ''}<button class="wide" data-pcmd="del">Remove from design</button>`}`);
  }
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
    <p class="muted">Select an object, wire or node to see its properties.</p>
    ${S.net.devices.some((d) => d.driver === 'sim') ? '<p class="muted">Simulated devices: select one to choose the test signal on its outputs (music, speech, tone, noise or silence) and its level. Turn on ▮ Meters to watch it.</p>' : ''}`;
}

// ---------- AVB devices: streams and gPTP, read-only ----------
const chRange = (s, side) => (s.firstCh == null ? '' : s.firstCh === s.lastCh ? `${side} ${s.firstCh}` : `${side} ${s.firstCh}–${s.lastCh}`);
function avbHtml(d) {
  const a = d.avb;
  if (!a) return '';
  const item = (s, side, from) => `<li><div class="sn"><b>${esc(s.name || `Stream ${s.index + 1}`)}</b><span class="pill st-${s.state}" title="${esc(s.status)}">${esc(s.status)}</span></div>
      <small>${esc(s.format)}${esc(chRange(s, ` · ${side}`))}</small>${from}</li>`;
  const ins = a.inputs.map((s) => item(s, 'inputs', `<small>From ${s.talker ? `<b>${esc(s.talker)}</b>${s.talkerStream ? ` · ${esc(s.talkerStream)}` : ''}` : 'no talker'}</small>`)).join('');
  const outs = a.outputs.map((s) => item(s, 'outputs', '')).join('');
  return `<h4>AVB streams</h4>
    <p class="muted avb-note">Read-only: FlowPatch shows AVB connections and their problems, but doesn't change them yet. Use your AVB controller (such as Hive) for that.</p>
    ${ins ? `<div class="avb-sh">Input streams</div><ul class="avb-streams">${ins}</ul>` : ''}
    ${outs ? `<div class="avb-sh">Output streams</div><ul class="avb-streams">${outs}</ul>` : ''}`;
}
function avbClockHtml(d) {
  const a = d.avb;
  if (!a || !d.online) return '';
  return `<h4>Clock</h4><dl class="kv">
      <dt>Protocol</dt><dd>gPTP (IEEE 802.1AS)</dd>
      <dt>Grandmaster</dt><dd>${esc(a.gptpGrandmaster || '—')}</dd>
      <dt>Domain</dt><dd>${a.gptpDomain}</dd></dl>
    <p class="muted avb-note">AVB devices follow the gPTP grandmaster, usually an AVB switch. FlowPatch can't change it.</p>`;
}

function deviceProps(name, o) {
  const d = deviceInfo(name);
  const avb = d.protocol === 'avb';
  const canWrite = d.present && d.online && !S.net.readOnly && !avb;
  const pen = (side, c) => (canWrite && !isLocked(name) ? `<button class="pen" data-pcmd="ren-ch" data-dev="${esc(name)}" data-side="${side}" data-num="${c.num}" title="Rename channel on the network">✎</button>` : '');
  const routes = effectiveRoutes();
  // canvas label: how the channel appears in this design (the device keeps its own name)
  const lblIn = (side, c) => `<input class="chl" data-chl="${side}" data-dev="${esc(name)}" data-num="${c.num}" value="${esc(chLabel(name, side, c.num))}" placeholder="canvas label" title="Canvas label: changes only this design, not the device">`;
  const rows = d.rx.map((c) => {
    const r = routes.get(rkey(name, c.num));
    const lk = wireLock(name, c.num), lkb = lk && lockBroken(rkey(name, c.num), routes);
    const lkMark = lk ? ` <span class="${lkb ? 'bad' : ''}" title="${esc(lkb ? `Locked to ${lk.txChannel}@${lk.txDevice}, not connected that way now` : 'Wire locked')}">🔒</span>` : '';
    return `<tr><td class="num">${c.num}</td><td>${esc(c.name)}${pen('rx', c)}${lblIn('rx', c)}</td><td>${r ? `<span class="pill st-${r.state}" title="${esc(r.label)}">${esc(r.txChannel)}@${esc(r.txDevice)}</span>` : '<span class="muted">—</span>'}${lkMark}</td></tr>`;
  }).join('');
  const subs = d.tx.map((c) => {
    let n = 0; for (const r of routes.values()) if (r.txDevice === name && r.txChannel === c.name) n++;
    const own = d.signal?.ch?.[c.num];
    const sigMark = own ? ` <span class="muted" title="Own simulated signal">∿ ${esc(sigName(own.type))}${own.type === 'auto' || own.type === 'off' ? '' : ` ${own.level}`}</span>` : '';
    return `<tr><td class="num">${c.num}</td><td>${esc(c.name)}${pen('tx', c)}${lblIn('tx', c)}</td><td>${n ? `${n} receiver${n > 1 ? 's' : ''}` : '<span class="muted">—</span>'}${sigMark}</td></tr>`;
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
  const clockHtml = avb ? avbClockHtml(d) : d.present && d.online ? `<h4>Clock</h4><dl class="kv">
      <dt>Role</dt><dd>${ck ? (ck.role === 'leader' ? `<b>Leader</b>${ck.preferred ? ' ★ preferred' : ''}` : 'Follower') : '<span class="muted">Not heard yet</span>'}</dd>
      <dt>Preferred Leader</dt><dd>${prefText(d, ck)}</dd>
      ${ck ? `<dt>Protocol</dt><dd>${ck.ptpVersion === 1 ? 'Dante (PTPv1)' : `AES67 (PTPv2, domain ${esc(ck.domain)})`}</dd>
      <dt>Clock ID</dt><dd>${esc(ck.clockId)}</dd>
      ${ck.role === 'leader' && ck.stratum != null ? `<dt>Stratum</dt><dd>${ck.stratum}</dd>` : ''}
      ${ck.syncIntervalMs ? `<dt>Sync interval</dt><dd>${ck.syncIntervalMs} ms</dd>` : ''}
      ${(d.clock || []).length > 1 ? `<dt>Also</dt><dd>${d.clock.filter((x) => x !== ck).map((x) => `${x.role} on PTPv${x.ptpVersion}`).join(', ')}</dd>` : ''}` : ''}
    </dl>
    ${d.preferredLeader === true ? `<button class="wide" data-clk="clear" data-dev="${esc(name)}"${S.net.readOnly ? ' disabled' : ''}>Clear Preferred Leader</button>`
      : `<button class="wide" data-clk="lead" data-dev="${esc(name)}"${S.net.readOnly ? ' disabled title="Read-only mode is on"' : ''}>★ Make clock leader…</button>`}` : '';
  return `
    <div class="dev-head"><span class="dot ${!d.present ? 'missing' : d.online ? 'on' : 'off'}"></span><b>${esc(name)}</b>${clockBadge(d)}</div>
    <button class="wide lock-btn${isLocked(name) ? ' active' : ''}" data-pcmd="lock" data-dev="${esc(name)}" title="A locked device's inputs can't be re-routed or disconnected, it can't be renamed, and its block can't be moved or removed. Saved with the design.">${isLocked(name) ? '🔒 Locked — click to unlock' : '🔓 Lock device'}</button>
    ${o ? `<label>Canvas label<input data-prop="label" value="${esc(o.label || '')}" placeholder="${esc(name)}"></label>` : ''}
    <div class="colrow"><span class="muted">Colour</span>${PALETTE.map((c) => `<button class="sw${deviceColor(name) === c ? ' on' : ''}" data-pcmd="color" data-dev="${esc(name)}" data-c="${c}" style="background:${c}" title="${c}"></button>`).join('')}<input type="color" class="colpick" data-dev="${esc(name)}" value="${deviceColor(name)}" title="Any colour"></div>
    <dl class="kv">
      <dt>Status</dt><dd>${!d.present ? 'Not on network' : d.online ? (d.error ? `Error: ${esc(d.error)}` : 'Online') : 'Offline'}</dd>
      <dt>Model</dt><dd>${esc(d.model || '—')}</dd>
      ${d.manufacturer ? `<dt>Maker</dt><dd>${esc(d.manufacturer)}</dd>` : ''}
      ${avb ? `${d.avb ? `<dt>Entity ID</dt><dd>${esc(d.avb.entityId)}</dd>
      <dt>MAC address</dt><dd>${esc(d.avb.mac)}</dd>
      ${d.avb.firmware ? `<dt>Firmware</dt><dd>${esc(d.avb.firmware)}</dd>` : ''}
      ${d.avb.serial ? `<dt>Serial</dt><dd>${esc(d.avb.serial)}</dd>` : ''}
      ${d.avb.group ? `<dt>Group</dt><dd>${esc(d.avb.group)}</dd>` : ''}
      <dt>Milan</dt><dd>${d.avb.milan ? 'Yes' : 'Not detected'}</dd>` : ''}
      <dt>Sample rate</dt><dd>${d.sampleRate ? `${d.sampleRate / 1000} kHz` : '—'}</dd>`
      : `<dt>IP address</dt><dd>${esc(d.ip || '—')}</dd>
      ${settable(d) && adv() ? '' : `<dt>Sample rate</dt><dd>${d.sampleRate ? `${d.sampleRate / 1000} kHz` : '—'}</dd>
      <dt>Encoding</dt><dd>${d.encoding ? `${d.encoding}-bit PCM` : '—'}</dd>
      <dt>Latency</dt><dd>${d.latencyMs != null ? `${+d.latencyMs.toFixed(3)} ms` : '—'}</dd>`}`}
      <dt>Channels</dt><dd>${d.rx.length} rx × ${d.tx.length} tx</dd>
      <dt>Source</dt><dd>${d.driver === 'sim' ? (avb ? 'Simulator (AVB)' : 'Simulator') : d.driver === 'dante' ? 'Dante network' : d.driver === 'avb' ? 'AVB network' : 'Design file (cached)'}</dd>
    </dl>
    ${settable(d) ? settingsHtml(name, d) : ''}
    ${clockHtml}
    ${o ? '' : `<button class="wide" data-pcmd="place" data-dev="${esc(name)}">Place on canvas</button>`}
    ${canWrite && !isLocked(name) ? `<button class="wide" data-pcmd="ren-dev" data-dev="${esc(name)}">Rename device on network…</button>` : ''}
    ${isSim ? `<button class="wide" data-pcmd="sim-online" data-dev="${esc(name)}" data-on="${d.online ? 0 : 1}">${d.online ? 'Simulate going offline' : 'Bring back online'}</button>` : ''}
    ${isSim && !avb && d.present && d.tx.length ? signalHtml(name, d) : ''}
    ${avb ? avbHtml(d) : ''}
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
    <dt>Status</dt><dd><span class="pill st-${r.state}">${esc(r.label || r.state)}</span></dd>
    <dt>Lock</dt><dd>${wireLock(dev, num) ? '🔒 Locked' : 'Not locked'}</dd>
    <dt>Drawn as</dt><dd>${isFlagRoute(k, r) ? `⚑ Flag “${esc(flagName(r.txDevice, r.txChannel) || r.txChannel)}”` : 'Wire'}</dd></dl>
    <button class="wide" data-pcmd="wflag" data-key="${esc(k)}">${isFlagRoute(k, r) ? 'Show as wire' : '⚑ Show as flag…'}</button>
    <button class="wide lock-btn${wireLock(dev, num) ? ' active' : ''}" data-pcmd="wlock" data-key="${esc(k)}" title="A locked wire can't be deleted, and its input can't be given another source, until it is unlocked. Saved with the design.">${wireLock(dev, num) ? '🔒 Locked — click to unlock' : '🔓 Lock wire'}</button>
    <button class="wide danger" data-pcmd="del"${wireLock(dev, num) ? ' disabled title="Unlock the wire first"' : ''}>Delete wire</button>`;
}

$('#props').addEventListener('change', (e) => {
  const t = e.target;
  if (t.dataset.dset) { if (t.value) confirmSetting(t.dataset.dev, t.dataset.dset, Number(t.value)); return; }
  if (t.dataset.sig) {
    const row = t.closest('.sigrow');
    sendSignal(t.dataset.dev, null, row.querySelector('[data-sig="type"]').value, Number(row.querySelector('[data-sig="level"]').value));
    return;
  }
  if (t.dataset.chl) { checkpoint(); setChLabel(t.dataset.dev, t.dataset.chl, Number(t.dataset.num), t.value); }
  if (t.classList.contains('colpick')) { checkpoint(); setDeviceColor(t.dataset.dev, t.value); renderProps(true); }
});
$('#props').addEventListener('input', (e) => {
  const t = e.target;
  if (t.dataset.sig === 'level') { t.closest('.sigrow').querySelector('.sigval').textContent = `${t.value} dBFS`; return; }
  if (t.dataset.chl) return;
  if (t.classList.contains('colpick')) { S.design.colors[t.dataset.dev] = t.value; render(); return; } // live preview while picking
  if (t.dataset.dprop) { S.design.name = t.value; changed(); return; }
  if (!t.dataset.prop) return;
  const o = S.design.objects.find((x) => S.sel.objects.has(x.id)); if (!o) return;
  const v = t.type === 'number' ? Number(t.value) : t.value;
  // a canvas label belongs to the device: both halves of a split device carry it
  for (const x of o.type === 'device' && t.dataset.prop === 'label' ? S.design.objects.filter((x) => x.type === 'device' && x.device === o.device) : [o]) x[t.dataset.prop] = v;
  render(); renderChrome(); localStorage.setItem('flowpatch.design', JSON.stringify(S.design));
});
$('#props').addEventListener('click', (e) => {
  const b = e.target.closest('[data-pcmd]'); if (!b) return;
  if (b.dataset.pcmd === 'del') deleteSelection();
  if (b.dataset.pcmd === 'expand') expandSelection();
  if (b.dataset.pcmd === 'color') { checkpoint(); setDeviceColor(b.dataset.dev, b.dataset.c); renderProps(); return; }
  if (b.dataset.pcmd === 'lock') { setLocked([b.dataset.dev], !isLocked(b.dataset.dev)); renderProps(); renderChrome(); }
  if (b.dataset.pcmd === 'wflag') {
    const r = effectiveRoutes().get(b.dataset.key); if (!r) return;
    if (isFlagRoute(b.dataset.key, r)) showAsWires([b.dataset.key]); else flagDialog(r.txDevice, r.txChannel, [b.dataset.key]);
    return;
  }
  if (b.dataset.pcmd === 'wlock') { const [d, n] = splitKey(b.dataset.key); setWireLocked([b.dataset.key], !wireLock(d, n)); renderProps(); }
  if (b.dataset.pcmd === 'place') { setView('canvas'); addDevice(b.dataset.dev); }
  if (b.dataset.pcmd === 'sim-online') api('/api/sim/online', { name: b.dataset.dev, online: b.dataset.on === '1' });
  if (b.dataset.pcmd === 'identify') identifyDevice(b.dataset.dev);
  if (b.dataset.pcmd === 'reboot') rebootDialog(b.dataset.dev);
  if (b.dataset.pcmd === 'sig-reset') sendSignal(b.dataset.dev, Object.keys(netDevice(b.dataset.dev)?.signal?.ch || {}).map(Number), 'device', 0);
  if (b.dataset.pcmd === 'ren-dev') renameDeviceDialog(b.dataset.dev);
  if (b.dataset.pcmd === 'ren-ch') renameChannelDialog(b.dataset.dev, b.dataset.side, Number(b.dataset.num));
});

// ---------- context menu ----------
function showContextMenu({ x, y, hit, world }) {
  const items = [];
  if (hit.kind === 'pin') {
    const pins = S.sel.pins.some((p) => p.obj === hit.id && p.side === hit.side && p.num === hit.num) ? S.sel.pins : [{ obj: hit.id, side: hit.side, num: hit.num }];
    items.push(...wireLockItems(wireKeysOfPins(pins)));
    const po = S.design.objects.find((q) => q.id === hit.id);
    items.push(...flagPinItems(pins, hit, po));
    if (hit.side === 'tx' && netDevice(po?.device)?.driver === 'sim' && netDevice(po?.device)?.protocol !== 'avb') {
      const nums = pins.filter((p) => p.obj === hit.id && p.side === 'tx').map((p) => p.num);
      items.push([`∿ Simulated signal${nums.length > 1 ? ` on ${nums.length} outputs` : ''}…`, () => signalDialog(po.device, nums)]);
    }
    items.push([pins.length > 1 ? `Disconnect ${pins.length} nodes` : (hit.side === 'rx' ? 'Disconnect input' : 'Disconnect all wires from output'), () => disconnectPins(pins)]);
  } else if (hit.kind === 'bundle') {
    const b = bundleInfo(hit.bundle); if (!b) return;
    const n = b.keys.length;
    items.push([isExpanded(hit.bundle) ? `Bundle these ${n} wires` : `Show the ${n} wires separately`, () => toggleBundle(hit.bundle)]);
    items.push(...wireLockItems(b.keys));
    if (adv()) items.push([`⚑ Show the ${n} wires as flags`, () => showAsFlags(b.keys)]);
    const free = b.keys.filter((k) => !wireLock(...splitKey(k)));
    items.push([`Disconnect ${free.length === n ? `all ${n} wires` : `${free.length} unlocked wires`}`, () => applyRoutes(free.map((k) => { const [d, num] = splitKey(k); return { rxDevice: d, rxChannel: num, txDevice: null, txChannel: null }; })), free.length > 0]);
  } else if (hit.kind === 'wire') {
    S.sel.wire = hit.key; render();
    const [wd, wn] = splitKey(hit.key), locked = !!wireLock(wd, wn);
    if (adv()) items.push([locked ? '🔓 Unlock wire' : '🔒 Lock wire', () => { setWireLocked([hit.key], !locked); renderProps(); }]);
    items.push([locked ? 'Delete wire (unlock it first)' : 'Delete wire', () => deleteSelection(), !locked]);
    if (adv()) items.push(null, ['⚑ Show as flag…', () => { const r = effectiveRoutes().get(hit.key); if (r) flagDialog(r.txDevice, r.txChannel, [hit.key]); }]);
    const bid = bundleOfWire(hit.key);
    if (bid) items.push(null, [isExpanded(bid) ? `Bundle the ${bundleInfo(bid).keys.length} wires from ${bundleInfo(bid).tx}` : `Show the ${bundleInfo(bid).keys.length} bundled wires separately`, () => toggleBundle(bid)]);
  } else if (hit.kind === 'obj') {
    const o = S.design.objects.find((q) => q.id === hit.id);
    if (!S.sel.objects.has(o.id) || S.sel.wire || S.sel.pins.length) {
      if (!S.sel.objects.has(o.id)) S.sel.objects = new Set([o.id]);
      S.sel.wire = null; S.sel.pins = []; render(); renderProps(true);
    }
    if (o.type === 'device') {
      const devs = [...new Set([...S.sel.objects].map((id) => S.design.objects.find((q) => q.id === id)).filter((q) => q?.type === 'device').map((q) => q.device))];
      const lockAll = !devs.every(isLocked);
      if (adv()) items.push([`${lockAll ? '🔒 Lock' : '🔓 Unlock'}${devs.length > 1 ? ` ${devs.length} devices` : ' device'}`, () => { setLocked(devs, lockAll); renderProps(); renderChrome(); }]);
      if (!focusInfo() && devs.length === 2) items.push(['⤢ Expanded view of these two', expandSelection]);
      items.push(null);
      if (settable(netDevice(o.device))) items.push(['Identify (flash its LEDs)', () => identifyDevice(o.device)]);
      items.push(['Rename label…', () => editLabel(o)]);
      if (hasSide(o, 'rx')) items.push(['Disconnect all inputs', () => disconnectDevice(o.device, 'rx')]);
      if (hasSide(o, 'tx')) items.push(['Disconnect all outputs', () => disconnectDevice(o.device, 'tx')]);
      if (hasSide(o, 'rx')) items.push(['Wire 1:1 from…', () => pickSource(o.device)]);
      if (hasSide(o, 'rx')) items.push(...wireLockItems(deviceInfo(o.device).rx.map((c) => rkey(o.device, c.num)).filter((k) => effectiveRoutes().has(k) || S.design.wireLocks?.[k]), 'input wire'));
      items.push(null);
      if (!focusInfo()) {
        const d = deviceInfo(o.device);
        if (devs.length === 1 && !o.part && d.rx.length && d.tx.length) items.push(['⇹ Split into inputs and outputs', () => { if (splitDevice(o.id)) toast(`${o.label || o.device}: outputs and inputs are now separate blocks. Drag them where you like, or use Arrange (outputs left, inputs right).`, 'info'); }]);
        if (devs.length === 1 && o.part) items.push(['Join inputs and outputs in one block', () => joinDevice(o.id)]);
        items.push([o.show === 'used' ? 'Show all channels' : 'Show only connected channels', () => { checkpoint(); o.show = o.show === 'used' ? 'all' : 'used'; changed(); }]);
        items.push([o.wires === 'labels' ? 'Draw wires as lines' : 'Show wires as labels', () => { checkpoint(); o.wires = o.wires === 'labels' ? 'lines' : 'labels'; changed(); }]);
        items.push(null);
      }
    } else items.push(['Edit text…', () => editLabel(o)]);
    if (focusInfo()) items.push(['⇄ Swap sides', swapFocus], ['✕ Close expanded view', closeFocus]);
    else {
      items.push(['Copy', doCopy], ['Duplicate', () => doPaste(duplicateSelection())]);
      if (adv() && S.sel.objects.size > 1) { items.push(null); items.push(...alignItems()); }
      items.push(null);
      items.push(['Remove from this page', () => deleteSelection()]);
    }
  } else if (hit.kind === 'tag') {
    items.push([`Go to ${hit.el.dataset.dev}`, () => focusDevice(hit.el.dataset.dev, hit.el.dataset.side)]);
  } else if (hit.kind === 'flag') {
    const tk = hit.el.dataset.tx, [sd, sc] = splitTxKey(tk), name = flagName(sd, sc) || sc;
    if (hit.side === 'rx') {
      S.sel.wire = hit.key; S.sel.objects.clear(); S.sel.pins = []; render();
      const locked = !!wireLock(...splitKey(hit.key));
      if (adv()) items.push(['Show as wire', () => showAsWires([hit.key])]);
      items.push([`Go to ${sd}`, () => focusDevice(sd, 'tx')]);
      if (adv()) items.push([`Edit flag “${name}” (name, colour)…`, () => flagDialog(sd, sc)]);
      if (adv()) items.push(['Connect to another flag…', () => connectFlagDialog([{ dev: splitKey(hit.key)[0], num: splitKey(hit.key)[1] }])]);
      items.push(null, ...wireLockItems([hit.key]));
      items.push([locked ? 'Disconnect (unlock it first)' : 'Disconnect', () => deleteSelection(), !locked]);
    } else {
      const dests = [...effectiveRoutes()].filter(([k, r]) => isFlagRoute(k, r) && txKey(r.txDevice, r.txChannel) === tk).map(([k]) => k);
      if (adv()) items.push([`Edit flag “${name}” (name, colour)…`, () => flagDialog(sd, sc)]);
      if (adv()) items.push([dests.length ? `Remove flag: draw its ${dests.length === 1 ? 'wire' : `${dests.length} wires`} again` : 'Remove flag', () => { checkpoint(); removeFlag(tk); changed(); }]);
      const devs = [...new Set(dests.map((k) => splitKey(k)[0]))].filter((d) => d !== sd);
      if (devs.length) items.push(null, ...devs.slice(0, 10).map((d) => [`Go to ${d}`, () => focusDevice(d, 'rx')]));
    }
  } else {
    if (focusInfo()) items.push(['⇄ Swap sides', swapFocus], ['✕ Close expanded view', closeFocus], null);
    if (adv()) items.push(['Add text label', () => addAnnotation('text', world.x, world.y)], ['Add group box', () => addAnnotation('group', world.x, world.y)]);
    items.push(['Paste', doPaste]);
    items.push(null);
    items.push(['Select all', selectAll]);
    items.push(['Arrange: outputs left, inputs right', autoArrange]);
    items.push(['Zoom to fit', zoomToFit]);
  }
  if (items.some(Boolean)) openMenu(items, x, y); // Basic view can leave a menu with nothing in it
}
/** Menu items to lock / unlock the wires into these receive channels, and to restore broken locks. */
function wireLockItems(keys, what) {
  if (!keys.length) return [];
  const routes = effectiveRoutes();
  const locked = keys.filter((k) => S.design.wireLocks?.[k]);
  const lockable = keys.filter((k) => !S.design.wireLocks?.[k] && routes.has(k));
  const broken = locked.filter((k) => lockBroken(k, routes) && netDevice(splitKey(k)[0])?.online);
  const n = (a) => (what ? `${a.length} ${what}${a.length === 1 ? '' : 's'}` : a.length === 1 ? 'wire' : `${a.length} wires`);
  const items = [];
  if (lockable.length && adv()) items.push([`🔒 Lock ${n(lockable)}`, () => { setWireLocked(lockable, true); renderProps(); }]);
  if (locked.length && adv()) items.push([`🔓 Unlock ${n(locked)}`, () => { setWireLocked(locked, false); renderProps(); }]);
  if (broken.length) items.push([`Restore locked ${broken.length === 1 ? 'source' : `sources (${broken.length})`}`, () => applyRoutes(broken.map((k) => { const [d, num] = splitKey(k); const l = S.design.wireLocks[k]; return { rxDevice: d, rxChannel: num, txDevice: l.txDevice, txChannel: l.txChannel }; }))]);
  return items;
}
// ---------- signal flags ----------
/** Flag items for the right-clicked node(s). */
function flagPinItems(pins, hit, po) {
  if (po?.type !== 'device' || !adv()) return [];
  const routes = effectiveRoutes(), items = [];
  if (hit.side === 'rx') {
    const inputs = pins.filter((p) => p.side === 'rx').map((p) => ({ dev: S.design.objects.find((q) => q.id === p.obj)?.device, num: p.num })).filter((p) => p.dev);
    const keys = inputs.map((p) => rkey(p.dev, p.num));
    const flagged = keys.filter((k) => isFlagRoute(k, routes.get(k)));
    const wired = keys.filter((k) => routes.has(k) && !isFlagRoute(k, routes.get(k)));
    if (wired.length === 1) items.push(['⚑ Show as flag…', () => { const r = routes.get(wired[0]); flagDialog(r.txDevice, r.txChannel, wired); }]);
    if (wired.length > 1) items.push([`⚑ Show ${wired.length} wires as flags`, () => showAsFlags(wired)]);
    if (flagged.length) items.push([flagged.length === 1 ? 'Show as wire' : `Show ${flagged.length} flags as wires`, () => showAsWires(flagged)]);
    if (Object.keys(S.design.flags || {}).length) items.push([inputs.length > 1 ? `⚑ Connect ${inputs.length} inputs to a flag…` : '⚑ Connect to flag…', () => connectFlagDialog(inputs)]);
  } else {
    const ch = deviceInfo(po.device).tx.find((c) => c.num === hit.num)?.name;
    if (!ch) return [];
    const nm = flagName(po.device, ch);
    items.push([nm ? `⚑ Edit flag “${nm}” (name, colour)…` : '⚑ Add signal flag…', () => flagDialog(po.device, ch)]);
    const wires = [...routes].filter(([k, r]) => r.txDevice === po.device && r.txChannel === ch && !isFlagRoute(k, r)).map(([k]) => k);
    if (wires.length) items.push([`⚑ Show its ${wires.length === 1 ? 'wire' : `${wires.length} wires`} as flags`, () => showAsFlags(wires)]);
  }
  return items.length ? [null, ...items, null] : [];
}
/** Name or rename an output's flag. With keys (inputs it feeds), also draw those connections as the flag. */
function flagDialog(dev, ch, keys = []) {
  const tk = txKey(dev, ch), cur = flagName(dev, ch);
  const routes = effectiveRoutes();
  const others = keys.length ? [...routes].filter(([k, r]) => r.txDevice === dev && r.txChannel === ch && !keys.includes(k) && !isFlagRoute(k, r)).map(([k]) => k) : [];
  const txc = deviceInfo(dev).tx.find((c) => c.name === ch);
  const title = keys.length ? 'Show the wire as a flag' : cur ? 'Edit flag' : 'Add a signal flag';
  const own = S.design.flagColors?.[tk] || '', auto = deviceColor(dev);
  let pick = own;
  modal(`<h3>${title}</h3>
    <p class="muted">Source: <b>${esc(dev)}</b> · output ${txc ? txc.num : ''} ${esc(ch)}. ${keys.length ? 'The wire is replaced by a flag at each end. ' : ''}To connect more inputs to it, drag from the output's flag to an input, or right-click an input → Connect to flag.</p>
    <label>Flag name<input id="flag-name" value="${esc(cur || defaultFlagName(dev, ch))}" maxlength="40" spellcheck="false"></label>
    <div class="colrow" id="flag-colors"><span class="muted">Colour</span>
      <button type="button" class="sw auto${own ? '' : ' on'}" data-fc="" style="background:${auto}" title="Automatic: the colour of ${esc(dev)}, like its wires">A</button>
      ${PALETTE.map((c) => `<button type="button" class="sw${own === c ? ' on' : ''}" data-fc="${c}" style="background:${c}" title="${c}"></button>`).join('')}
      <input type="color" id="flag-color" value="${own || auto}" title="Any colour"></div>
    ${others.length ? `<label><input type="checkbox" id="flag-all" style="display:inline;width:auto"> Also show the other ${others.length} wire${others.length > 1 ? 's' : ''} from this output as the flag</label>` : ''}
    <p class="warn" id="flag-err" hidden></p>`,
  'OK', () => {
    const name = $('#flag-name').value.trim(), err = $('#flag-err');
    const fail = (msg) => { err.textContent = msg; err.hidden = false; $('#flag-name').focus(); return false; };
    if (!name) return fail('Enter a name for the flag.');
    const owner = flagOwner(name, tk);
    if (owner) { const [od, oc] = splitTxKey(owner); return fail(`“${name}” is already the flag of ${od} · ${oc}. Flag names must be unique.`); }
    checkpoint();
    setFlagName(dev, ch, name);
    setFlagColor(tk, pick);
    const all = [...keys, ...($('#flag-all')?.checked ? others : [])];
    flagRoutes(all.map((k) => { const [d, n] = splitKey(k); return { rxDevice: d, rxChannel: n, txDevice: dev, txChannel: ch }; }));
    changed();
  });
  const row = $('#flag-colors');
  const mark = () => row.querySelectorAll('.sw').forEach((b) => b.classList.toggle('on', b.dataset.fc === pick));
  row.addEventListener('click', (e) => { const b = e.target.closest('[data-fc]'); if (b) { pick = b.dataset.fc; mark(); } });
  $('#flag-color').addEventListener('input', (e) => { pick = e.target.value; mark(); });
  setTimeout(() => { $('#flag-name').focus(); $('#flag-name').select(); }, 0);
}
/** Draw these connections (input keys) as flags, each named after its source. */
function showAsFlags(keys) {
  const routes = effectiveRoutes();
  const list = keys.map((k) => { const r = routes.get(k); if (!r) return null; const [d, n] = splitKey(k); return { rxDevice: d, rxChannel: n, txDevice: r.txDevice, txChannel: r.txChannel }; }).filter(Boolean);
  if (!list.length) return;
  checkpoint(); flagRoutes(list); changed();
  if (list.length > 1) toast(`${list.length} wires are now flags. Right-click a flag to rename it.`, 'info');
}
function showAsWires(keys) { checkpoint(); unflagRoutes(keys); changed(); }
/** Pick a flag and connect these inputs [{dev, num}] to its source, drawn as the flag. */
function connectFlagDialog(inputs) {
  const flags = Object.entries(S.design.flags || {}).map(([tk, name]) => ({ tk, name, src: splitTxKey(tk) }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  if (!flags.length || !inputs.length) return;
  const r0 = inputs.length === 1 ? effectiveRoutes().get(rkey(inputs[0].dev, inputs[0].num)) : null;
  const curTk = r0 ? txKey(r0.txDevice, r0.txChannel) : '';
  const opts = (q) => flags.map((f, i) => [f, i]).filter(([f]) => !q || `${f.name} ${f.src[0]} ${f.src[1]}`.toLowerCase().includes(q))
    .map(([f, i]) => `<option value="${i}">${esc(f.name)}   —   ${esc(f.src[0])} · ${esc(f.src[1])}</option>`).join('');
  modal(`<h3>Connect ${inputs.length === 1 ? `input ${inputs[0].num} on ${esc(inputs[0].dev)}` : `${inputs.length} inputs`} to a flag</h3>
    ${flags.length > 6 ? '<input id="flag-filter" placeholder="Filter flags" spellcheck="false">' : ''}
    <select id="flag-pick" size="${Math.min(10, Math.max(3, flags.length))}">${opts('')}</select>
    <p class="muted">${inputs.length > 1 ? 'Every one of these inputs gets the same source. ' : ''}The connection is drawn as the flag, not as a wire.</p>`,
  'Connect', () => {
    const f = flags[$('#flag-pick').value];
    if (!f) return false;
    connectToFlag(inputs, f.tk);
  });
  const pick = $('#flag-pick');
  pick.value = String(Math.max(0, flags.findIndex((f) => f.tk === curTk)));
  pick.ondblclick = () => $('#modal [data-m="ok"]').click();
  const filter = $('#flag-filter');
  if (filter) {
    filter.oninput = () => { pick.innerHTML = opts(filter.value.trim().toLowerCase()); pick.selectedIndex = 0; };
    setTimeout(() => filter.focus(), 0);
  } else setTimeout(() => pick.focus(), 0);
}
function hideMenu() { $('#menu').hidden = true; }
function openMenu(items, x, y) {
  items = items.filter((it, i, a) => it || (i > 0 && a[i - 1] && a.slice(i + 1).some(Boolean)));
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
    ...(adv() ? [...alignItems(), null] : []),
    [S.design.colorWires === false ? 'Colour wires by source device' : 'Plain wire colour (status only)', () => { checkpoint(); S.design.colorWires = S.design.colorWires === false; changed(); }],
    ['Shuffle device colours', () => { checkpoint(); S.design.colors = {}; changed(); }],
    [bundlesOn() ? 'Draw every wire separately' : 'Bundle wires between the same devices', () => { checkpoint(); S.design.bundleWires = !bundlesOn(); changed(); }], null,
    ...(adv() ? [['New page', addPage], ['Export page as SVG…', exportSVG], ['Print page…  (Ctrl+P)', printPage]] : []),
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
  if (window.FlowPatchNative?.saveText) {
    try { const p = await window.FlowPatchNative.saveText(svgText, pageFileName(), 'svg', 'SVG image'); if (p) toast(`Exported ${p}`); }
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
  host.hidden = !adv() && S.design.pages.length < 2;
  host.innerHTML = S.design.pages.map((p, i) => `<button class="ptab${i === S.design.page ? ' active' : ''}" data-page="${i}" title="Double-click to rename, right-click for more">${esc(p.name)}<span class="pcount">${p.objects.filter((o) => o.type === 'device').length}</span></button>`).join('')
    + (adv() ? `<button class="ptab add" data-cmd="add-page" title="Add page">+</button>` : '');
}
$('#page-tabs').addEventListener('click', (e) => { const b = e.target.closest('[data-page]'); if (b) switchPage(Number(b.dataset.page)); });
$('#page-tabs').addEventListener('dblclick', (e) => { const b = e.target.closest('[data-page]'); if (b && adv()) renamePage(Number(b.dataset.page)); });
$('#page-tabs').addEventListener('contextmenu', (e) => {
  const b = e.target.closest('[data-page]'); if (!b) return;
  e.preventDefault();
  if (!adv()) return;
  const i = Number(b.dataset.page), n = S.design.pages.length;
  openMenu([
    ['Rename page…', () => renamePage(i)],
    ['Move left', () => movePage(i, -1), i > 0], ['Move right', () => movePage(i, 1), i < n - 1], null,
    ['Delete page', () => {
      const lk = S.design.pages[i].objects.filter((o) => o.type === 'device' && isLocked(o.device));
      if (lk.length) { toast(`🔒 This page holds locked devices: ${lk.map((o) => o.device).join(', ')}`, 'error'); return; }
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
    setTimeout(() => applyRoutes(changes).then((r) => { if (r !== false) toast(`${changes.length} route(s) made`); }), 0);
  });
}

function editLabel(o) {
  const field = o.type === 'text' ? 'text' : 'label';
  modal(`<h3>${o.type === 'device' ? 'Canvas label for ' + esc(o.device) : 'Edit ' + (o.type === 'text' ? 'text' : 'group label')}</h3>
    <input id="lbl" value="${esc(o[field] || '')}" placeholder="${esc(o.device || '')}">
    ${o.type === 'device' ? '<p class="muted">The label only changes how the object appears in this design. The Dante device name on the network is not changed.</p>' : ''}`,
  'OK', () => {
    checkpoint();
    // both halves of a split device carry its label
    for (const x of o.type === 'device' ? S.design.objects.filter((x) => x.type === 'device' && x.device === o.device) : [o]) x[field] = $('#lbl').value;
    changed();
  });
  setTimeout(() => { $('#lbl').focus(); $('#lbl').select(); }, 0);
}

// Dialogs stack: a dialog opened from another one (or from its OK button) shows on top, and the one below
// comes back when it closes. Only the top dialog takes keys.
const modals = [];
function modal(html, okText, onOk, onCancel) {
  const m = $('#modal');
  modals[modals.length - 1]?.node.remove();
  const tmp = document.createElement('div');
  tmp.innerHTML = `<div class="dialog">${html}<div class="actions"><button data-m="cancel">${okText ? 'Cancel' : 'Close'}</button>${okText ? `<button class="primary" data-m="ok">${esc(okText)}</button>` : ''}</div></div>`;
  const me = { node: tmp.firstElementChild, click: null };
  m.append(me.node); m.hidden = false;
  let ok = false, done = false;
  const close = () => {
    if (done) return; done = true;
    document.removeEventListener('keydown', key, true);
    const top = modals[modals.length - 1] === me;
    modals.splice(modals.indexOf(me), 1);
    if (top) {
      me.node.remove();
      const under = modals[modals.length - 1];
      if (under) { m.append(under.node); m.onclick = under.click; under.node.querySelector('[data-m="ok"]')?.focus(); }
      else { m.hidden = true; m.innerHTML = ''; m.onclick = null; }
    }
    if (!ok && onCancel) onCancel();
  };
  const accept = () => { if (onOk && onOk() === false) return; ok = true; close(); };
  const key = (e) => {
    if (modals[modals.length - 1] !== me) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(); return; }
    // Enter on a button or link in the dialog presses that button; elsewhere it means OK
    if (e.key === 'Enter' && !(me.node.contains(e.target) && /^(TEXTAREA|BUTTON|A)$/.test(e.target.tagName))) { e.preventDefault(); e.stopImmediatePropagation(); accept(); }
  };
  me.click = (e) => { const b = e.target.closest('[data-m]'); if (!b || !me.node.contains(b)) return; if (b.dataset.m === 'ok') accept(); else close(); };
  modals.push(me);
  document.addEventListener('keydown', key, true);
  m.onclick = me.click;
  me.node.querySelector('[data-m="ok"]')?.focus();
}

// ---------- simulated signal (demo / simulator devices only) ----------
const SIG_TYPES = [['auto', 'Demo mix (varied)'], ['music', 'Music'], ['speech', 'Speech'], ['tone', 'Steady tone'], ['noise', 'Pink noise'], ['off', 'Silence']];
const sigName = (t) => (SIG_TYPES.find(([v]) => v === t) || [t, t])[1];
const sigNoLevel = (t) => t === 'auto' || t === 'off' || t === 'device';
function signalHtml(name, d) {
  const s = d.signal || { type: 'auto', level: -18, ch: {} };
  const own = Object.keys(s.ch || {}).length;
  return `<h4>Simulated signal</h4>
    <div class="sigrow"><select data-sig="type" data-dev="${esc(name)}" title="What the outputs play">${SIG_TYPES.map(([v, l]) => `<option value="${v}"${s.type === v ? ' selected' : ''}>${l}</option>`).join('')}</select>
      <input type="range" min="-60" max="0" step="1" value="${s.level}" data-sig="level" data-dev="${esc(name)}" title="Level (dBFS)"${sigNoLevel(s.type) ? ' disabled' : ''}><span class="sigval">${sigNoLevel(s.type) ? '' : `${s.level} dBFS`}</span></div>
    <p class="muted">Plays on all ${d.tx.length} outputs; inputs wired to them show the same level. A tone at 0 dBFS shows clipping.
      ${own ? `${own} output${own > 1 ? 's play' : ' plays'} its own signal. <button class="link" data-pcmd="sig-reset" data-dev="${esc(name)}">Reset ${own > 1 ? 'them' : 'it'}</button>` : 'Right-click an output to give it its own signal.'}</p>`;
}
async function sendSignal(dev, channels, type, level) {
  try { await api('/api/sim/signal', { name: dev, channels, type, level }); }
  catch (err) { toast(err.message, 'error'); return; }
  if (!S.meters) { setMeterMode(true); toast('Level meters turned on so you can see the signal'); }
}
function signalDialog(dev, nums) {
  const s = netDevice(dev)?.signal || { type: 'auto', level: -18, ch: {} };
  const cur = nums.length === 1 ? s.ch?.[nums[0]] : null;
  const lv = cur ? cur.level : s.level;
  modal(`<h3>Simulated signal: ${nums.length === 1 ? `output ${nums[0]}` : `${nums.length} outputs`} on ${esc(dev)}</h3>
    <label>Signal<select id="sig-type"><option value="device"${cur ? '' : ' selected'}>Same as the device (${esc(sigName(s.type))})</option>${SIG_TYPES.map(([v, l]) => `<option value="${v}"${cur?.type === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
    <label>Level <span id="sig-val">${lv} dBFS</span><input id="sig-level" type="range" min="-60" max="0" step="1" value="${lv}"></label>
    <p class="muted">Inputs wired to ${nums.length === 1 ? 'this output' : 'these outputs'} show the same level. A tone at 0 dBFS shows clipping.</p>`,
  'Apply', () => { sendSignal(dev, nums, $('#sig-type').value, Number($('#sig-level').value)); });
  const sync = () => { const off = sigNoLevel($('#sig-type').value); $('#sig-level').disabled = off; $('#sig-val').textContent = off ? '' : `${$('#sig-level').value} dBFS`; };
  $('#sig-level').addEventListener('input', sync); $('#sig-type').addEventListener('change', sync); sync();
}

// ---------- confirmation mode ----------
// ---------- theme: Auto (follows the system) / Light / Dark ----------
const THEMES = ['auto', 'light', 'dark'];
const darkMq = matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const t = localStorage.getItem('flowpatch.theme') || 'auto';
  document.documentElement.dataset.theme = t === 'dark' || (t === 'auto' && darkMq.matches) ? 'dark' : 'light';
  const b = $('#theme-toggle');
  if (b) { b.textContent = { auto: '◐ Auto', light: '☀ Light', dark: '☾ Dark' }[t]; b.title = `Theme: ${t === 'auto' ? 'follows the system setting' : t}. Click to change.`; }
}
$('#theme-toggle').addEventListener('click', () => {
  const t = localStorage.getItem('flowpatch.theme') || 'auto';
  localStorage.setItem('flowpatch.theme', THEMES[(THEMES.indexOf(t) + 1) % 3]);
  applyTheme(); render();
});
darkMq.addEventListener?.('change', () => { applyTheme(); render(); });
applyTheme();

// ---------- level meters ----------
// Polled only while shown. Dante devices that send "signal presence" in their heartbeat show levels;
// the simulator makes some up. Channels without a level stay empty.
// Levels are pushed about 25 times a second while meters are on: Tauri events in the desktop app,
// an event stream from the Node server, or the in-page simulator in the demo.
let meterUnsub = null;
function subscribeMeters(cb) {
  if (window.FlowPatchMeters) return window.FlowPatchMeters.subscribe(cb);
  const es = new EventSource('/api/meters/stream');
  es.addEventListener('meters', (e) => cb(JSON.parse(e.data)));
  return () => es.close();
}
function setMeterMode(on) {
  S.meters = on; localStorage.setItem('flowpatch.meters', on ? '1' : '0');
  const b = $('#meter-toggle'); b.classList.toggle('active', on);
  b.title = on ? 'Level meters are on. Shown for simulated devices and for Dante devices that broadcast signal presence. Click to hide.' : 'Show level meters on every channel';
  if (meterUnsub) { meterUnsub(); meterUnsub = null; }
  render();
  if (on) meterUnsub = subscribeMeters(setMeters); else setMeters({});
}
$('#meter-toggle').addEventListener('click', () => setMeterMode(!S.meters));
setMeterMode(localStorage.getItem('flowpatch.meters') === '1');

S.confirm = localStorage.getItem('flowpatch.confirm') === '1';
function setConfirm(on) {
  S.confirm = on; localStorage.setItem('flowpatch.confirm', on ? '1' : '0');
  toast(on ? 'Confirmation mode on: live routing changes are shown for approval first' : 'Confirmation mode off');
  renderChrome();
}
$('#confirm-toggle').addEventListener('click', () => setConfirm(!S.confirm));

const chanName = (dev, side, num) => (deviceInfo(dev)[side] || []).find((c) => c.num === num)?.name || '';
/** Summary line such as "4 channels from STAGEBOX-A into FOH-CONSOLE". */
function changeSummary(changes) {
  const adds = changes.filter((c) => c.txDevice), clears = changes.filter((c) => !c.txDevice);
  const pairs = new Map();
  for (const c of adds) { const k = `${c.txDevice} → ${c.rxDevice}`; pairs.set(k, (pairs.get(k) || 0) + 1); }
  const parts = [...pairs].map(([k, n]) => { const [a, b] = k.split(' → '); return `<b>${n}</b> channel${n > 1 ? 's' : ''} from <b>${esc(a)}</b> into <b>${esc(b)}</b>`; });
  if (clears.length) parts.push(`disconnect <b>${clears.length}</b> input${clears.length > 1 ? 's' : ''} on <b>${esc([...new Set(clears.map((c) => c.rxDevice))].join(', '))}</b>`);
  return parts.join('; ');
}
setConfirmHook((changes, why) => new Promise((resolve) => {
  const rows = changes.map((c) => {
    const now = liveRoute(c.rxDevice, c.rxChannel);
    const replaces = c.txDevice && now && (now.txDevice !== c.txDevice || now.txChannel !== c.txChannel);
    return `<tr class="${!c.txDevice ? 'clear' : replaces ? 'replace' : ''}">
      <td>${c.txDevice ? `${esc(c.txDevice)} · <b>${esc(c.txChannel)}</b>` : '<i>nothing</i>'}</td>
      <td class="arrow">→</td>
      <td>${esc(c.rxDevice)} · ${c.rxChannel} <b>${esc(chanName(c.rxDevice, 'rx', c.rxChannel))}</b></td>
      <td class="muted">${now ? `${replaces || !c.txDevice ? 'was' : 'already'} ${esc(now.txChannel)}@${esc(now.txDevice)}` : 'was unused'}</td></tr>`;
  }).join('');
  const nRepl = changes.filter((c) => { const now = liveRoute(c.rxDevice, c.rxChannel); return c.txDevice && now && (now.txDevice !== c.txDevice || now.txChannel !== c.txChannel); }).length;
  modal(`<h3>${why === 'undo' ? 'Confirm undo on the network' : 'Confirm routing change'}</h3>
    <p>${changeSummary(changes)}.</p>
    ${nRepl ? `<p class="warn">${nRepl} input${nRepl > 1 ? 's are' : ' is'} already in use and will be switched to the new source.</p>` : ''}
    <div class="difftab confirm-tab"><table><tr><th>Source (TX)</th><th></th><th>Destination (RX)</th><th>Currently</th></tr>${rows}</table></div>
    <p class="muted">Confirmation mode is on. Turn it off with the ✔ Confirm button in the toolbar.</p>`,
  changes.some((c) => c.txDevice) ? `Route ${changes.length} channel${changes.length > 1 ? 's' : ''}` : `Disconnect ${changes.length}`,
  () => resolve(true), () => resolve(false));
}));

// ---------- routing snapshots ----------
/** Current routing of one receive channel: the network in Live mode, the design in Offline mode. */
function currentRoute(dev, num) {
  if (S.mode === 'live' && netDevice(dev)?.online) { const r = liveRoute(dev, num); return r ? { txDevice: r.txDevice, txChannel: r.txChannel } : null; }
  const r = S.design.routes[rkey(dev, num)]; return r ? { txDevice: r.txDevice, txChannel: r.txChannel } : null;
}
function captureRoutes(devices) {
  const routes = {};
  for (const name of devices) for (const c of deviceInfo(name).rx) routes[rkey(name, c.num)] = currentRoute(name, c.num);
  return routes;
}
// ---------- routing check: things worth a second look, for devices placed in the design ----------
// (var and function declarations: renderChrome runs while this module is still loading)
function chNm(dev, side, num) { return chLabel(dev, side, num) || deviceInfo(dev)[side].find((c) => c.num === num)?.name || `${num}`; }
var showAcked = showAcked || false, shownIssues = shownIssues || [];
function routingIssues() {
  const routes = effectiveRoutes(), placed = placedDeviceNames(), out = [];
  const pairs = new Map(), byOutput = new Map(), status = new Map();
  for (const [k, r] of routes) {
    const [rx, n] = splitKey(k);
    if (!placed.has(rx)) continue;
    const txc = deviceInfo(r.txDevice).tx.find((c) => c.name === r.txChannel);
    // problems reported by the network, one entry per device pair and kind of problem
    if (r.state === 'error' || r.state === 'warn' || r.state === 'offline') {
      const sk = `${r.txDevice}\u0001${rx}\u0001${r.state === 'offline' ? 'offline' : r.label}`;
      if (!status.has(sk)) status.set(sk, { r, keys: [] });
      status.get(sk).keys.push(k);
    }
    if (lockBroken(k, routes)) {
      const l = S.design.wireLocks[k];
      out.push({ id: `lock|${k}|${r.txDevice}|${r.txChannel}`, level: 'error', key: k, text: `Locked wire changed: ${chNm(rx, 'rx', n)} on ${rx}`, sub: `Locked to ${l.txChannel} on ${l.txDevice}, now fed by ${r.txChannel} on ${r.txDevice}` });
    }
    if (!txc) continue;
    const pk = `${r.txDevice}\u0001${rx}`;
    if (!pairs.has(pk)) pairs.set(pk, []);
    pairs.get(pk).push({ k, txNum: txc.num, rxNum: n, r, rx });
    const ok = `${r.txDevice}\u0001${txc.num}\u0001${rx}`;
    if (!byOutput.has(ok)) byOutput.set(ok, []);
    byOutput.get(ok).push(n);
  }
  for (const [k, l] of Object.entries(S.design.wireLocks || {})) {
    if (routes.has(k)) continue;
    const [rx, n] = splitKey(k);
    if (!placed.has(rx)) continue;
    out.push({ id: `lock|${k}|-`, level: 'error', key: k, text: `Locked wire disconnected: ${chNm(rx, 'rx', n)} on ${rx}`, sub: `Locked to ${l.txChannel} on ${l.txDevice}, now has no source` });
  }
  for (const { r, keys } of status.values()) {
    const [rx, n] = splitKey(keys[0]);
    out.push({ id: `st|${keys.join(',')}|${r.label}`, level: r.state === 'error' ? 'error' : 'warn', key: keys[0],
      text: keys.length > 1 ? `${keys.length} wires ${r.txDevice} ➜ ${rx}: ${r.state === 'offline' ? 'device offline' : r.label}` : `${chNm(rx, 'rx', n)} on ${rx}: ${r.state === 'offline' ? 'device offline' : r.label}`,
      sub: keys.length > 1 ? `Inputs ${keys.map((k) => splitKey(k)[1]).join(', ')}` : `Fed by ${r.txChannel} on ${r.txDevice}` });
  }
  // AVB devices following different gPTP grandmasters: their clocks don't agree, so audio between them drops.
  const gms = new Map();
  for (const d of S.net.devices) if (d.avb && d.online && placed.has(d.name) && d.avb.gptpGrandmaster) {
    if (!gms.has(d.avb.gptpGrandmaster)) gms.set(d.avb.gptpGrandmaster, []);
    gms.get(d.avb.gptpGrandmaster).push(d.name);
  }
  if (gms.size > 1) {
    const groups = [...gms.entries()].sort((a, b) => b[1].length - a[1].length);
    out.push({ id: `gptp|${groups.map(([g, ns]) => `${g}:${ns.sort().join(',')}`).join('|')}`, level: 'error', key: rkey(groups[1][1][0], 1),
      text: `AVB devices follow ${gms.size} different gPTP grandmasters`,
      sub: `${groups.map(([g, ns]) => `${ns.join(', ')} → ${g}`).join('; ')}. Audio between them drops: check the AVB switches and links.` });
  }
  // wires out of sequence: the other wires between these two devices run in order (n -> m, n+1 -> m+1 ...).
  // A connection shown as a flag was set apart on purpose, so it is not reported.
  for (const list of opts.checkSeq ? pairs.values() : []) {
    const runs = seqRuns(list);
    if (!runs.some((g) => g.length >= 2)) continue;
    for (const g of runs) if (g.length === 1 && !isFlagRoute(g[0].k, g[0].r)) {
      const w = g[0];
      out.push({ id: `seq|${w.k}|${w.r.txDevice}|${w.txNum}`, level: 'warn', key: w.k,
        text: `Out of sequence: ${chNm(w.r.txDevice, 'tx', w.txNum)} ➜ ${chNm(w.rx, 'rx', w.rxNum)} on ${w.rx}`,
        sub: `Output ${w.txNum} of ${w.r.txDevice} goes to input ${w.rxNum}; the other wires between these devices run in order` });
    }
  }
  // one output feeding several inputs of the same device (usually a doubled patch)
  for (const [ok, nums] of opts.checkDup ? byOutput : []) if (nums.length > 1) {
    const [tx, txNum, rx] = ok.split('\u0001');
    nums.sort((a, b) => a - b);
    out.push({ id: `dup|${ok}|${nums.join(',')}`, level: 'info', key: rkey(rx, nums[1]),
      text: `${chNm(tx, 'tx', Number(txNum))} on ${tx} feeds ${nums.length} inputs of ${rx}`, sub: `Inputs ${nums.join(', ')}` });
  }
  const rank = { error: 0, warn: 1, info: 2 };
  return out.sort((a, b) => rank[a.level] - rank[b.level]);
}
function renderIssues() {
  const host = $('#issue-list'); if (!host) return;
  const all = routingIssues(), acked = S.design.ackIssues || {};
  const open = all.filter((i) => !acked[i.id]), nAcked = all.length - open.length;
  shownIssues = showAcked ? all : open;
  const worst = open[0]?.level;
  const cnt = $('#issue-count');
  cnt.textContent = open.length || ''; cnt.className = worst === 'error' ? 'error' : worst === 'warn' ? 'warn' : '';
  const ico = { error: '⛔', warn: '⚠', info: 'ℹ' };
  const rows = shownIssues.slice(0, 40).map((it, i) => `<li data-issue="${i}" class="lv-${it.level}" title="Click to show it on the canvas"><span class="ico">${ico[it.level]}</span><span class="dn">${esc(it.text)}<small>${esc(it.sub || '')}</small></span>${acked[it.id] ? `<button class="ack" data-unack="${i}" title="Mark as a problem again">↺</button>` : `<button class="ack" data-ack="${i}" title="It's intended: hide it">✓</button>`}</li>`);
  if (shownIssues.length > 40) rows.push(`<li class="muted-row">and ${shownIssues.length - 40} more</li>`);
  if (!open.length && !showAcked) rows.push(`<li class="ok-row">✓ No problems found</li>`);
  if (nAcked) rows.push(`<li class="muted-row" data-toggle-acked>${showAcked ? 'Hide' : 'Show'} ${nAcked} marked as intended</li>`);
  host.innerHTML = rows.join('');
}
$('#issue-list').addEventListener('click', (e) => {
  if (e.target.closest('[data-toggle-acked]')) { showAcked = !showAcked; renderIssues(); return; }
  const ack = e.target.closest('[data-ack], [data-unack]');
  if (ack) {
    const it = shownIssues[Number(ack.dataset.ack ?? ack.dataset.unack)]; if (!it) return;
    checkpoint(); S.design.ackIssues ||= {};
    if (ack.dataset.ack != null) S.design.ackIssues[it.id] = true; else delete S.design.ackIssues[it.id];
    changed(); return;
  }
  const li = e.target.closest('[data-issue]'); if (!li) return;
  const it = shownIssues[Number(li.dataset.issue)]; if (!it) return;
  const [dev] = splitKey(it.key);
  setView('canvas'); focusDevice(dev, 'rx');
  if (pageOfDevice(dev) < 0) return;
  S.sel.objects.clear();
  if (effectiveRoutes().has(it.key)) S.sel.wire = it.key;
  else { const o = S.design.objects.find((x) => x.type === 'device' && x.device === dev && hasSide(x, 'rx')); S.sel.pins = o ? [{ obj: o.id, side: 'rx', num: splitKey(it.key)[1] }] : []; }
  render(); renderProps(true);
});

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
  const changes = [], offline = new Set(), locked = new Set(), lockedWires = [];
  for (const [k, want] of Object.entries(sn.routes)) {
    const [dev, num] = splitKey(k);
    if (S.mode === 'live' && !netDevice(dev)?.online) { offline.add(dev); continue; }
    if (isLocked(dev)) { locked.add(dev); continue; }
    if (!deviceInfo(dev).rx.some((c) => c.num === num)) continue;
    const have = currentRoute(dev, num);
    if ((want?.txDevice || null) !== (have?.txDevice || null) || (want?.txChannel || null) !== (have?.txChannel || null)) {
      if (lockBreakBy({ rxDevice: dev, rxChannel: num, txDevice: want?.txDevice, txChannel: want?.txChannel })) { lockedWires.push(k); continue; }
      changes.push({ rxDevice: dev, rxChannel: num, rxName: deviceInfo(dev).rx.find((c) => c.num === num)?.name || '', txDevice: want?.txDevice || null, txChannel: want?.txChannel || null, from: have });
    }
  }
  return { changes, offline: [...offline], locked: [...locked], lockedWires };
}
function recallSnapshot(i) {
  const sn = S.design.snapshots[i]; if (!sn) return;
  if (S.mode === 'live' && S.net.readOnly) { toast(READ_ONLY_MSG, 'error'); return; }
  const { changes, offline, locked, lockedWires } = snapshotChanges(sn);
  if (!changes.length) { toast(lockedWires.length ? `Nothing to change: the only differences are ${lockedWires.length} locked wire(s)` : offline.length ? `Nothing to change on online devices. Not online: ${offline.join(', ')}` : `Routing already matches “${sn.name}”`); return; }
  const rows = changes.map((c) => `<tr><td>${esc(c.rxDevice)} · ${c.rxChannel} ${esc(c.rxName)}</td><td class="muted">${c.from ? esc(`${c.from.txChannel}@${c.from.txDevice}`) : '—'}</td><td>→</td><td>${c.txDevice ? esc(`${c.txChannel}@${c.txDevice}`) : '<i>clear</i>'}</td></tr>`).join('');
  const where = S.mode === 'live' ? 'on the network now' : 'in this offline design (use Send to network afterwards)';
  modal(`<h3>Recall “${esc(sn.name)}”</h3>
    <p>${changes.length} receive channel(s) on ${new Set(changes.map((c) => c.rxDevice)).size} device(s) will change ${where}.</p>
    ${offline.length ? `<p class="warn">Skipped (not online): ${offline.map(esc).join(', ')}</p>` : ''}
    ${locked.length ? `<p class="warn">Skipped (🔒 locked): ${locked.map(esc).join(', ')}</p>` : ''}
    ${lockedWires.length ? `<p class="warn">Skipped: ${lockedWires.length} 🔒 locked wire${lockedWires.length > 1 ? 's' : ''}</p>` : ''}
    <div class="difftab"><table><tr><th>Receiver</th><th>Now</th><th></th><th>Snapshot</th></tr>${rows}</table></div>`,
  S.mode === 'live' ? 'Recall to network' : 'Recall into design', () => {
    applyRoutes(changes.map(({ rxDevice, rxChannel, txDevice, txChannel }) => ({ rxDevice, rxChannel, txDevice, txChannel })), { confirmed: true });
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
  const lockedOut = [];
  const diff = computeDiff(lockedOut);
  const skipped = [...placedDeviceNames()].filter((n) => !netDevice(n)?.online);
  const lockedDevs = [...placedDeviceNames()].filter((n) => isLocked(n) && netDevice(n)?.online);
  if (!diff.length) { toast(lockedOut.length ? `Nothing to send: the only differences are ${lockedOut.length} locked wire(s)` : skipped.length ? `Nothing to send. ${skipped.length} device(s) in the design are not online.` : 'Network already matches the design'); return; }
  const rows = diff.map((c) => `<tr><td>${esc(c.rxDevice)} · ${c.rxChannel} ${esc(c.rxName)}</td><td class="muted">${c.from ? esc(`${c.from.txChannel}@${c.from.txDevice}`) : '—'}</td><td>→</td><td>${c.txDevice ? esc(`${c.txChannel}@${c.txDevice}`) : '<i>clear</i>'}</td></tr>`).join('');
  modal(`<h3>Send design to network</h3>
    <p>${diff.length} receive channel(s) will change on ${new Set(diff.map((c) => c.rxDevice)).size} device(s).</p>
    ${skipped.length ? `<p class="warn">Skipped (not online): ${skipped.map(esc).join(', ')}</p>` : ''}
    ${lockedDevs.length ? `<p class="warn">Skipped (🔒 locked): ${lockedDevs.map(esc).join(', ')}</p>` : ''}
    ${lockedOut.length ? `<p class="warn">Skipped: ${lockedOut.length} 🔒 locked wire${lockedOut.length > 1 ? 's' : ''}</p>` : ''}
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
  if (window.FlowPatchNative) {
    try { const p = await window.FlowPatchNative.save(JSON.stringify(S.design, null, 2), fname); if (p) toast(`Saved ${p}`); }
    catch (err) { toast(String(err), 'error'); }
    return;
  }
  const blob = new Blob([JSON.stringify(S.design, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${S.design.name.replace(/[^\w\- ]+/g, '_') || 'design'}.fpd.json`;
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast('Design saved');
}
async function openDesign() {
  // Browser, and Android (no native open dialog): the web file picker.
  if (!window.FlowPatchNative || window.FlowPatchNative.mobile) { $('#file-input').click(); return; }
  try { const t = await window.FlowPatchNative.open(); if (t) loadDesignText(t); }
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
      propsDevice = null;
      if (S.mode === 'live') {
        // Opening a design while live would silently overwrite the network — switch to offline so the user can review & Send.
        S.mode = 'offline'; localStorage.setItem('flowpatch.mode', 'offline'); document.body.classList.add('offline');
        toast('Opened in Offline mode — review, then "Send to network" to apply');
      }
      changed(); setTimeout(zoomToFit, 0);
    } catch (err) { toast(err.message, 'error'); }
  }
}

// ---------- desktop: network settings ----------
// ---------- options ----------
/** ⚙ Options: this computer's preferences (they apply at once), plus the design's own wire settings. */
function showOptions() {
  const sel = (k, text) => `<select data-opt="${k}">${optionChoices(k).map((v) => `<option value="${v}"${opts[k] === v ? ' selected' : ''}>${esc(text(v))}</option>`).join('')}</select>`;
  const chk = (k) => `<input type="checkbox" data-opt="${k}"${opts[k] ? ' checked' : ''}>`;
  const row = (title, hint, ctl, cls = '') => `<div class="optrow${cls}"><div><b>${title}</b>${hint ? `<span class="muted">${hint}</span>` : ''}</div>${ctl}</div>`;
  const pick = (id, cur, list) => `<select id="${id}">${list.map(([v, t]) => `<option value="${v}"${cur === v ? ' selected' : ''}>${t}</option>`).join('')}</select>`;
  modal(`<h3>Options</h3><div class="optgrid">
    <h4>Canvas</h4>
    ${row('Bundle wires into a trunk from', 'Wires in sequence between two devices (output n ➜ input m, n+1 ➜ m+1 …) are drawn as one trunk', sel('trunkMin', (v) => `${v} wires`))}
    ${row('Arrowheads on wires', 'Show which way the signal flows', chk('arrows'))}
    ${row('Trace on hover', 'Hovering a node highlights its whole route and fades the other wires', chk('trace'))}
    ${row('Clock badges', 'LEADER / FOLLOWER in each device header', chk('clockBadges'))}
    ${row('New blocks show', 'Channels shown when a device is placed; ▾ on a block changes it later', sel('newBlocks', (v) => (v === 'all' ? 'All channels' : 'Connected channels only')))}
    ${row('Grid', '', chk('grid'))}
    ${row('Snap to the grid', 'Blocks and annotations move in 10-pixel steps', chk('snap'))}
    ${row('Mouse wheel', 'For a trackpad or a mouse that scrolls sideways, choose Scrolls', sel('wheel', (v) => (v === 'zoom' ? 'Zooms' : 'Scrolls (Ctrl + wheel zooms)')))}
    <h4>Level meters</h4>
    ${row('Show level meters', 'Signal levels on each channel (the ▮ Meters button)', `<input type="checkbox" id="opt-meters"${S.meters ? ' checked' : ''}>`)}
    ${row('Peak hold', 'How long the peak tick stays before it falls (at least 3 s at clip)', sel('peakHold', (v) => (v ? `${v} s` : 'No peak tick')))}
    <h4>Routing check</h4>
    ${row('Wires out of sequence', 'e.g. Mic 4 ➜ In 5 when the other wires between the two devices run 1:1', chk('checkSeq'))}
    ${row('One output feeding several inputs of a device', 'Usually a doubled patch', chk('checkDup'))}
    <h4>Start-up and safety</h4>
    ${row('Start in', 'Offline: nothing is sent to the network until you choose Live', sel('startMode', (v) => (v === 'last' ? 'The mode used last' : 'Offline design')))}
    ${row('Confirm every live change', 'Review routing changes before they are sent (the ✔ Confirm button)', `<input type="checkbox" id="opt-confirm"${S.confirm ? ' checked' : ''}>`, ' adv')}
    <h4>Appearance</h4>
    ${row('Theme', '', pick('opt-theme', localStorage.getItem('flowpatch.theme') || 'auto', [['auto', 'Follow the system'], ['light', 'Light'], ['dark', 'Dark']]))}
    ${row('View', 'Basic hides the advanced controls; what Advanced sets still applies', pick('opt-ui', uiMode, [['basic', 'Basic'], ['advanced', 'Advanced']]))}
    <h4>This design <span class="muted">(saved in the design file)</span></h4>
    ${row('Wire colours', '', pick('opt-colors', S.design.colorWires !== false ? '1' : '0', [['1', 'Colour of the source device'], ['0', 'Status colours only']]))}
    ${row('Bundle wires', 'Off: every wire is drawn separately', `<input type="checkbox" id="opt-bundles"${bundlesOn() ? ' checked' : ''}>`)}
    ${window.FlowPatchNative ? `<h4>Network</h4>${row('Network interface, simulator and read-only mode', 'Also: export diagnostics', '<button type="button" id="opt-net">Network settings…</button>')}` : ''}
    <p><button type="button" id="opt-reset">Reset options to their defaults</button></p>
  </div>`, null);
  const grid = $('.optgrid');
  grid.addEventListener('change', (e) => {
    const t = e.target;
    if (t.dataset.opt) {
      const k = t.dataset.opt, list = optionChoices(k);
      setOption(k, list ? list.find((v) => String(v) === t.value) : t.checked);
    } else if (t.id === 'opt-confirm') setConfirm(t.checked);
    else if (t.id === 'opt-meters') setMeterMode(t.checked);
    else if (t.id === 'opt-theme') { localStorage.setItem('flowpatch.theme', t.value); applyTheme(); render(); }
    else if (t.id === 'opt-ui') setUi(t.value);
    else if (t.id === 'opt-colors') { checkpoint(); S.design.colorWires = t.value === '1'; changed(); }
    else if (t.id === 'opt-bundles') { checkpoint(); S.design.bundleWires = t.checked; changed(); }
  });
  $('#opt-net')?.addEventListener('click', () => showSettings());
  $('#opt-reset').addEventListener('click', () => {
    resetOptions();
    grid.querySelectorAll('[data-opt]').forEach((el) => { if (el.type === 'checkbox') el.checked = opts[el.dataset.opt]; else el.value = String(opts[el.dataset.opt]); });
    toast('Options are back to their defaults');
  });
}

async function showSettings() {
  if (!window.FlowPatchNative) return;
  const s = await window.FlowPatchNative.getSettings();
  const ifs = S.net.interfaces || [];
  modal(`<h3>Network settings</h3>
    <label><input type="checkbox" id="set-dante" ${s.dante ? 'checked' : ''} style="display:inline;width:auto"> Discover and control Dante devices</label>
    <label>Network interface for Dante${window.FlowPatchNative.mobile ? '' : ' and AVB'}
      <select id="set-iface"><option value="">All interfaces</option>${ifs.map((i) => `<option value="${esc(i.address)}" ${s.iface === i.address || s.iface === i.ifname ? 'selected' : ''}>${esc(i.ifname)} — ${esc(i.address)}</option>`).join('')}</select></label>
    ${window.FlowPatchNative.mobile ? '' : `<label><input type="checkbox" id="set-avb" ${s.avb ? 'checked' : ''} style="display:inline;width:auto"> Discover AVB and Milan devices (read-only)</label>
    <p class="muted">Shows AVB devices, their channels and stream connections. Needs Npcap on Windows (npcap.com) or libpcap on macOS and Linux; see the documentation.${S.net.avb ? ` <b class="${S.net.avb.running ? '' : 'bad'}">${esc(S.net.avb.running ? S.net.avb.message : `Not running: ${S.net.avb.message}`)}</b>` : ''}</p>`}
    <label><input type="checkbox" id="set-sim" ${s.simulator ? 'checked' : ''} style="display:inline;width:auto"> Add simulated demo devices</label>
    <label><input type="checkbox" id="set-ro" ${s.readOnly ? 'checked' : ''} style="display:inline;width:auto"> Read-only mode: watch the network but never change routing or names</label>
    <p class="muted">FlowPatch restarts to apply these settings. Your design is kept.</p>
    <h4>Troubleshooting</h4>
    <p class="muted">Saves a file with the device list, event log and the last few thousand control packets and discovery records. Send it along when something doesn't work on a real network.</p>
    <button class="wide" id="set-diag">Export diagnostics…</button>`,
  'Save & restart', () => {
    const apply = () => window.FlowPatchNative.setSettings({ dante: $('#set-dante').checked, simulator: $('#set-sim').checked, iface: $('#set-iface').value || null, readOnly: $('#set-ro').checked, avb: $('#set-avb') ? $('#set-avb').checked : !!s.avb })
      .catch((err) => toast(String(err), 'error'));
    // A mobile app cannot restart itself: it closes, and the user opens it again.
    if (window.FlowPatchNative.mobile) setTimeout(() => modal('<h3>Settings saved</h3><p>FlowPatch will now close. Open it again to use the new settings.</p>', 'Close FlowPatch', apply), 0);
    else apply();
  });
  $('#set-diag').addEventListener('click', async () => {
    try { const p = await window.FlowPatchNative.exportDiagnostics(S.design); if (p) toast(`Diagnostics saved to ${p}`); }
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
  if (isLocked(name)) { toast(`🔒 ${name} is locked. Unlock it to rename.`, "error"); return; }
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
  else if (mod && e.key.toLowerCase() === 'p' && adv()) { e.preventDefault(); printPage(); }
  else if (mod && e.key === 'PageDown') { e.preventDefault(); switchPage(S.design.page + 1); }
  else if (mod && e.key === 'PageUp') { e.preventDefault(); switchPage(S.design.page - 1); }
  else if ((e.key === 'Delete' || e.key === 'Backspace') && S.view === 'canvas') { e.preventDefault(); deleteSelection(); }
  else if (e.key === 'Escape') {
    const menuOpen = !$('#menu').hidden;
    hideMenu();
    if (!menuOpen && focusInfo()) { closeFocus(); return; }
    S.sel.objects.clear(); S.sel.wire = null; S.sel.pins = []; render(); renderProps();
  }
  else if (e.key === 'f' && !mod) zoomToFit();
  else if (e.key === 'l' && !mod && S.view === 'canvas' && adv()) toggleSelectedWireLocks();
});
window.addEventListener('resize', () => emit('view'));

// ---------- expanded view: two devices side by side ----------
/** Selected device blocks, one per device (both halves of a split device count once). */
function selectedDeviceIds() {
  const seen = new Set();
  return [...S.sel.objects].map((id) => S.design.objects.find((o) => o.id === id))
    .filter((o) => o?.type === 'device' && !seen.has(o.device) && seen.add(o.device)).map((o) => o.id);
}
function expandSelection() {
  if (focusInfo()) { closeFocus(); return; }
  const ids = selectedDeviceIds();
  if (ids.length !== 2) { toast('Select two devices first: click one, then Ctrl-click the other'); return; }
  if (S.view !== 'canvas') setView('canvas');
  openFocus(ids);
}
function renderFocusBar() {
  const f = focusInfo(), bar = $('#focus-bar'), btn = $('#expand-btn');
  if (!bar || !btn) return;
  btn.classList.toggle('active', !!f);
  btn.disabled = !f && selectedDeviceIds().length !== 2;
  btn.title = f ? 'Close the expanded view (Esc)' : 'Expanded view: select two devices (click one, Ctrl-click the other) to see them side by side, large, with every channel';
  bar.hidden = !f || S.view !== 'canvas';
  if (f) bar.innerHTML = `<span class="ico">⤢</span><b title="${esc(f[0])}">${esc(f[0])}</b><span class="arrow">⇄</span><b title="${esc(f[1])}">${esc(f[1])}</b>
    <button data-fcmd="swap" title="Swap sides">⇄ Swap</button><button class="primary" data-fcmd="close" title="Back to the page (Esc)">✕ Close</button>`;
}
$('#focus-bar').addEventListener('click', (e) => {
  const b = e.target.closest('[data-fcmd]'); if (!b) return;
  if (b.dataset.fcmd === 'swap') swapFocus(); else closeFocus();
});
function toggleSelectedWireLocks() {
  const keys = S.sel.wire ? [S.sel.wire] : wireKeysOfPins(S.sel.pins);
  if (!keys.length) return;
  const lockAll = !keys.every((k) => S.design.wireLocks?.[k]);
  const n = setWireLocked(keys, lockAll);
  if (n) toast(`${lockAll ? '🔒 Locked' : '🔓 Unlocked'} ${n} wire${n > 1 ? 's' : ''}`);
  renderProps();
}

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
