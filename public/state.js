// Shared client state, design model, diff engine and network calls.

export const S = {
  net: { devices: [], drivers: [], interfaces: [] },
  design: newDesign(),
  mode: 'live',          // 'live' = edits go straight to the network; 'offline' = edit design, then Send
  view: 'canvas',        // 'canvas' | 'matrix'
  sel: { objects: new Set(), wire: null, pins: [] }, // pins: [{obj, side, num}]
  logs: [],
  connected: false,
  history: [], future: [],
};

const listeners = {};
export const on = (ev, fn) => ((listeners[ev] ||= []).push(fn));
export const emit = (ev, data) => (listeners[ev] || []).forEach((f) => f(data));

export function newPage(name) { return { id: Math.random().toString(36).slice(2, 10), name, objects: [], view: { x: 60, y: 40, k: 1 } }; }

/** Design format v2: several canvas pages share one routing table. */
export function newDesign() {
  return withPageAccessors({ format: 'patchbay-design', version: 2, name: 'Untitled design', pages: [newPage('Page 1')], page: 0, routes: {}, cache: {}, snapshots: [] });
}

/** design.objects / design.view always mean "the current page" (not saved: non-enumerable). */
function withPageAccessors(d) {
  const cur = () => d.pages[Math.min(d.page, d.pages.length - 1)];
  Object.defineProperty(d, 'objects', { get: () => cur().objects, set: (v) => { cur().objects = v; }, enumerable: false, configurable: true });
  Object.defineProperty(d, 'view', { get: () => cur().view, set: (v) => { cur().view = v; }, enumerable: false, configurable: true });
  return d;
}

// ---------- pages ----------
export function switchPage(i) {
  if (i < 0 || i >= S.design.pages.length || i === S.design.page) return;
  S.design.page = i;
  S.sel.objects.clear(); S.sel.wire = null; S.sel.pins = [];
  changed(); emit('selection'); emit('view');
}
export function addPage() {
  checkpoint();
  S.design.pages.push(newPage(`Page ${S.design.pages.length + 1}`));
  switchPage(S.design.pages.length - 1);
}
export function deletePage(i) {
  if (S.design.pages.length < 2) return;
  checkpoint();
  S.design.pages.splice(i, 1);
  S.design.page = Math.min(S.design.page, S.design.pages.length - 1);
  S.sel.objects.clear(); changed(); emit('selection');
}
export function movePage(i, dir) {
  const j = i + dir; const p = S.design.pages;
  if (j < 0 || j >= p.length) return;
  checkpoint();
  [p[i], p[j]] = [p[j], p[i]];
  if (S.design.page === i) S.design.page = j; else if (S.design.page === j) S.design.page = i;
  changed();
}
/** Index of the first page (other than the current one, preferred) where a device is placed. */
export function pageOfDevice(name) {
  const pages = S.design.pages;
  const has = (p) => p.objects.some((o) => o.type === 'device' && o.device === name);
  if (has(pages[S.design.page])) return S.design.page;
  return pages.findIndex(has);
}

export const rkey = (dev, num) => `${dev}\u0001${num}`;
export const splitKey = (k) => { const [d, n] = k.split('\u0001'); return [d, Number(n)]; };
export const uid = () => Math.random().toString(36).slice(2, 10);

export function netDevice(name) { return S.net.devices.find((d) => d.name === name) || null; }

/** Device info for drawing: live data if on the network, otherwise last cached copy (offline). */
export function deviceInfo(name) {
  const live = netDevice(name);
  if (live) return { ...live, present: true };
  const c = S.design.cache[name];
  if (c) return { ...c, name, online: false, present: false, rx: c.rx.map((r) => ({ ...r, txDevice: null, txChannel: null, status: 0 })) };
  return { name, online: false, present: false, model: 'Unknown device', tx: [], rx: [] };
}

/** Devices placed on any page of the design (Send / snapshots scope). */
export function placedDeviceNames() {
  return new Set(S.design.pages.flatMap((p) => p.objects).filter((o) => o.type === 'device').map((o) => o.device));
}
export function pageDeviceNames() {
  return new Set(S.design.objects.filter((o) => o.type === 'device').map((o) => o.device));
}

// ---------- clock (PTP) ----------
/** A device's Dante clock role: the PTPv1 entry if heard, else the first one (AES67 / PTPv2). */
export function clockOf(d) { const c = d && d.clock; return c && c.length ? c.find((x) => x.ptpVersion === 1) || c[0] : null; }

/** Network-wide clock picture for the toolbar chip. */
export function clockSummary() {
  const leaders = S.net.clockLeaders || [];
  const v1 = leaders.filter((l) => l.info.ptpVersion === 1);
  const byDomain = new Map();
  for (const l of v1) { const k = l.info.domain || ''; byDomain.set(k, [...(byDomain.get(k) || []), l]); }
  const split = [...byDomain.values()].find((ls) => ls.length > 1) || null;
  const onlineDante = S.net.devices.filter((d) => d.online).length;
  return { listening: !!S.net.clockListening, leaders, v1, split, primary: v1[0] || leaders[0] || null, onlineDante };
}
const leaderName = (l) => l.device || l.ip;
export { leaderName };

export function liveRoute(dev, num) {
  const d = netDevice(dev);
  const c = d && d.rx.find((r) => r.num === num);
  return c && c.txDevice ? { txDevice: c.txDevice, txChannel: c.txChannel, status: c.status, statusInfo: c.statusInfo } : null;
}

/** Routes to draw. Live: network truth. Offline: design, flagged pending where it differs from the network. */
export function effectiveRoutes() {
  const out = new Map();
  if (S.mode === 'live') {
    for (const d of S.net.devices) for (const c of d.rx) {
      if (c.txDevice) out.set(rkey(d.name, c.num), { txDevice: c.txDevice, txChannel: c.txChannel, status: c.status, state: d.online ? c.statusInfo?.state || 'warn' : 'offline', label: c.statusInfo?.label || '' });
    }
  } else {
    for (const [k, r] of Object.entries(S.design.routes)) {
      const [dev, num] = splitKey(k);
      const live = liveRoute(dev, num);
      const same = live && live.txDevice === r.txDevice && live.txChannel === r.txChannel;
      out.set(k, { ...r, status: same ? live.status : -1, state: same ? live.statusInfo?.state || 'warn' : 'pending', label: same ? live.statusInfo?.label : 'Not yet sent to network' });
    }
  }
  return out;
}

/** Diff design vs network, scoped to receivers of devices placed in the design and present on the network. */
export function computeDiff() {
  const changes = [];
  for (const name of placedDeviceNames()) {
    const d = netDevice(name);
    if (!d || !d.online) continue;
    for (const c of d.rx) {
      const want = S.design.routes[rkey(name, c.num)] || null;
      const have = c.txDevice ? { txDevice: c.txDevice, txChannel: c.txChannel } : null;
      const differs = (want?.txDevice || null) !== (have?.txDevice || null) || (want?.txChannel || null) !== (have?.txChannel || null);
      if (differs) changes.push({ rxDevice: name, rxChannel: c.num, rxName: c.name, txDevice: want?.txDevice || null, txChannel: want?.txChannel || null, from: have });
    }
  }
  return changes;
}

// ---------- undo ----------
const snap = () => JSON.stringify({ pages: S.design.pages, page: S.design.page, routes: S.design.routes, snapshots: S.design.snapshots });
export function checkpoint() {
  S.history.push(snap()); if (S.history.length > 200) S.history.shift();
  S.future = [];
}
export function undo() { if (!S.history.length) return; S.future.push(snap()); restore(S.history.pop()); }
export function redo() { if (!S.future.length) return; S.history.push(snap()); restore(S.future.pop()); }
function restore(s) {
  const prev = S.design.routes;
  const v = JSON.parse(s);
  S.design.pages = v.pages; S.design.page = Math.min(v.page, v.pages.length - 1); S.design.routes = v.routes; S.design.snapshots = v.snapshots || [];
  if (S.mode === 'live') {
    // push any routing difference the undo introduced back to the network
    const changes = [];
    const keys = new Set([...Object.keys(prev), ...Object.keys(v.routes)]);
    for (const k of keys) {
      const a = prev[k], b = v.routes[k];
      if ((a?.txDevice) !== (b?.txDevice) || (a?.txChannel) !== (b?.txChannel)) {
        const [dev, num] = splitKey(k);
        changes.push({ rxDevice: dev, rxChannel: num, txDevice: b?.txDevice || null, txChannel: b?.txChannel || null });
      }
    }
    if (changes.length) sendChanges(changes);
  }
  S.sel.objects.clear(); S.sel.wire = null;
  changed();
}

// ---------- routing ----------
/** changes: [{rxDevice, rxChannel, txDevice|null, txChannel|null}] */
export const READ_ONLY_MSG = 'Read-only mode is on: Patchbay will not change the network.';

export async function applyRoutes(changes, { record = true } = {}) {
  if (!changes.length) return;
  if (S.mode === 'live' && S.net.readOnly) { toast(READ_ONLY_MSG, 'error'); return; }
  if (record) checkpoint();
  for (const c of changes) {
    const k = rkey(c.rxDevice, c.rxChannel);
    if (c.txDevice) S.design.routes[k] = { txDevice: c.txDevice, txChannel: c.txChannel };
    else delete S.design.routes[k];
  }
  changed();
  if (S.mode === 'live') {
    const r = await sendChanges(changes.filter((c) => netDevice(c.rxDevice)?.online));
    const bad = (r.results || []).filter((x) => !x.ok);
    if (bad.length) toast(`${bad.length} routing change(s) failed: ${bad[0].error || 'see event log'}`, 'error');
  }
}

export async function sendChanges(changes) {
  if (!changes.length) return { results: [] };
  try { return await api('/api/apply', { changes }); }
  catch (e) { toast(e.message, 'error'); return { results: [] }; }
}

export async function api(path, body) {
  const r = await fetch(path, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

/** After a device is renamed on the network, carry the design along: objects, routes, cache. */
export function renameDeviceInDesign(oldName, newName) {
  const d = S.design;
  for (const p of d.pages || [{ objects: d.objects }]) for (const o of p.objects) if (o.type === 'device' && o.device === oldName) o.device = newName;
  const routes = {};
  for (const [k, r] of Object.entries(d.routes)) {
    const [dev, num] = splitKey(k);
    routes[rkey(dev === oldName ? newName : dev, num)] = r.txDevice === oldName ? { ...r, txDevice: newName } : r;
  }
  d.routes = routes;
  if (d.cache[oldName]) { d.cache[newName] = d.cache[oldName]; delete d.cache[oldName]; }
  for (const snap of d.snapshots || []) {
    const sr = {};
    for (const [k, r] of Object.entries(snap.routes)) {
      const [dev, num] = splitKey(k);
      sr[rkey(dev === oldName ? newName : dev, num)] = r && r.txDevice === oldName ? { ...r, txDevice: newName } : r;
    }
    snap.routes = sr;
    snap.devices = snap.devices.map((n) => (n === oldName ? newName : n));
  }
}

/** After a transmit channel is renamed, point design routes at the new name. */
export function renameTxChannelInDesign(device, oldName, newName) {
  for (const r of Object.values(S.design.routes)) if (r.txDevice === device && r.txChannel === oldName) r.txChannel = newName;
}

// ---------- persistence ----------
let saveTimer;
export function changed() {
  emit('render');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => localStorage.setItem('patchbay.design', JSON.stringify(S.design)), 300);
}

export function loadDesign(obj) {
  if (!obj || obj.format !== 'patchbay-design') throw new Error('Not a Patchbay design file');
  const o = { ...obj };
  if (!o.pages) { // v1 files: one canvas
    o.pages = [{ ...newPage('Page 1'), objects: o.objects || [], view: o.view || { x: 60, y: 40, k: 1 } }];
    o.page = 0;
  }
  delete o.objects; delete o.view;
  const d = newDesign();
  for (const k of Object.keys(d)) if (o[k] === undefined) o[k] = d[k];
  o.version = 2;
  o.page = Math.min(Math.max(0, o.page || 0), o.pages.length - 1);
  o.snapshots ||= [];
  S.design = withPageAccessors(o);
  S.history = []; S.future = [];
  S.sel.objects.clear(); S.sel.wire = null; S.sel.pins = [];
}

export function toast(msg, level = 'info') { emit('toast', { msg, level }); }
