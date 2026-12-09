// Shared client state, design model, diff engine and network calls.

export const S = {
  net: { devices: [], drivers: [], interfaces: [] },
  design: newDesign(),
  mode: 'live',          // 'live' = edits go straight to the network; 'offline' = edit design, then Send
  meters: false,         // level meters shown on the canvas (polled while on)
  confirm: false,        // confirmation mode: every live routing change is shown and must be confirmed first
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
  return withPageAccessors({ format: 'flowpatch-design', version: 2, name: 'Untitled design', pages: [newPage('Page 1')], page: 0, routes: {}, cache: {}, snapshots: [], locks: {}, wireLocks: {}, chLabels: {}, colors: {}, flags: {}, flagged: {}, flagColors: {} });
}

/** design.objects / design.view always mean "the current page" (not saved: non-enumerable). */
function withPageAccessors(d) {
  const cur = () => d.pages[Math.min(d.page, d.pages.length - 1)];
  Object.defineProperty(d, 'objects', { get: () => cur().objects, set: (v) => { cur().objects = v; }, enumerable: false, configurable: true });
  Object.defineProperty(d, 'view', { get: () => cur().view, set: (v) => { cur().view = v; }, enumerable: false, configurable: true });
  return d;
}

// ---------- device locks ----------
// A locked device's inputs cannot be re-routed or disconnected, it cannot be renamed, and its blocks stay put.
// Locks belong to the design (saved with it), not to the device: Dante's own PIN lock is not available to FlowPatch.
export const isLocked = (name) => !!S.design.locks?.[name];
export function setLocked(names, on) {
  S.design.locks ||= {};
  for (const n of names) { if (on) S.design.locks[n] = true; else delete S.design.locks[n]; }
  changed();
}
/** Objects on the current page that may not move or be removed. */
export const objLocked = (o) => o?.type === 'device' && isLocked(o.device);
/** AVB devices (real or simulated, live or cached): FlowPatch shows their connections but does not change them yet. */
export const isAvb = (name) => (netDevice(name) || S.design.cache?.[name])?.protocol === 'avb';
export const AVB_READ_ONLY_MSG = 'AVB connections are read-only in this version of FlowPatch. Change them in your AVB controller (such as Hive) for now.';
/** Drops changes that would touch an AVB device (as receiver or source), with a toast. */
export function withoutAvb(changes) {
  const keep = changes.filter((c) => !isAvb(c.rxDevice) && !(c.txDevice && isAvb(c.txDevice)));
  if (keep.length < changes.length) toast(AVB_READ_ONLY_MSG, 'error');
  return keep;
}
/** Drops changes to locked receivers and changes that would break a locked wire, with a toast naming them. */
export function withoutLocked(changes) {
  const blocked = new Set(changes.filter((c) => isLocked(c.rxDevice)).map((c) => c.rxDevice));
  if (blocked.size) toast(`🔒 Locked, not changed: ${[...blocked].join(', ')}. Unlock the device to change its inputs.`, 'error');
  const wires = changes.filter((c) => !blocked.has(c.rxDevice) && lockBreakBy(c));
  if (wires.length) {
    const l = lockBreakBy(wires[0]);
    toast(wires.length === 1
      ? `🔒 Locked wire not changed: ${l.txDevice} · ${l.txChannel} → ${wires[0].rxDevice} · input ${wires[0].rxChannel}. Unlock the wire first.`
      : `🔒 ${wires.length} locked wires not changed. Unlock them first.`, 'error');
  }
  return blocked.size || wires.length ? changes.filter((c) => !blocked.has(c.rxDevice) && !lockBreakBy(c)) : changes;
}

// ---------- wire locks ----------
// A locked wire (one subscription: source → receive channel) can't be deleted, and its input can't be given
// another source, until the wire is unlocked. Saved with the design, like device locks. The lock remembers its
// source: if the input is changed outside the app (or its device goes away), the lock shows as broken and
// still protects the input; re-applying the locked source is always allowed.
export const wireLock = (dev, num) => S.design.wireLocks?.[rkey(dev, num)] || null;
/** The lock a routing change would break, or null. */
export function lockBreakBy(c) {
  const l = wireLock(c.rxDevice, c.rxChannel);
  return l && (l.txDevice !== (c.txDevice || null) || l.txChannel !== (c.txChannel || null)) ? l : null;
}
/** Lock (to its current source) or unlock the wires into the given receive channels (rkeys). Returns how many changed. */
export function setWireLocked(keys, on) {
  const L = (S.design.wireLocks ||= {});
  const routes = effectiveRoutes(); let n = 0;
  for (const k of keys) {
    if (on) { const r = routes.get(k); if (r && !L[k]) { L[k] = { txDevice: r.txDevice, txChannel: r.txChannel }; n++; } }
    else if (L[k]) { delete L[k]; n++; }
  }
  if (n) changed();
  return n;
}
/** A locked wire whose input now has another source, or none. routes: effectiveRoutes(). */
export function lockBroken(k, routes = effectiveRoutes()) {
  const l = S.design.wireLocks?.[k]; if (!l) return false;
  const r = routes.get(k);
  return !r || r.txDevice !== l.txDevice || r.txChannel !== l.txChannel;
}

// ---------- device colours ----------
// Each device gets a colour from the palette (randomly, preferring colours not yet used);
// its block header and every wire it sends take that colour. The user can change it.
export const PALETTE = ['#2f6fb3', '#c0392b', '#2c8a4b', '#8e44ad', '#d35400', '#16a085', '#b7950b', '#c2185b', '#5d6d7e', '#6d4c41', '#1f618d', '#689f38'];
export function deviceColor(name, assign = true) {
  const C = (S.design.colors ||= {});
  if (!C[name] && assign) {
    const used = Object.values(C);
    const least = Math.min(...PALETTE.map((c) => used.filter((u) => u === c).length));
    const pool = PALETTE.filter((c) => used.filter((u) => u === c).length === least);
    C[name] = pool[Math.floor(Math.random() * pool.length)];
  }
  return C[name] || null;
}
export function setDeviceColor(name, color) { (S.design.colors ||= {})[name] = color; changed(); }
export const colorWires = () => S.design.colorWires !== false;

// ---------- options: this computer's preferences (⚙ Options), not saved in the design ----------
// [default, allowed values]; no list means on/off.
const OPTION_KINDS = {
  trunkMin: [4, [2, 3, 4, 5, 6, 8]],    // wires in sequence between two devices that are drawn as one trunk
  arrows: [true],                       // arrowheads on wires
  trace: [true],                        // hovering a node traces its route and fades the other wires
  clockBadges: [true],                  // LEADER / FOLLOWER badge in each device header
  newBlocks: ['all', ['all', 'used']],  // channels shown on a newly placed block
  grid: [true],                         // grid behind the canvas
  snap: [true],                         // blocks and annotations move in grid steps
  wheel: ['zoom', ['zoom', 'pan']],     // mouse wheel zooms, or scrolls (Ctrl + wheel zooms)
  peakHold: [1.5, [0, 1, 1.5, 3, 10]],  // seconds the meters' peak tick holds (0: no tick)
  checkSeq: [true],                     // routing check: wires out of sequence
  checkDup: [true],                     // routing check: one output feeding several inputs of a device
  startMode: ['last', ['last', 'offline']], // start in the mode used last, or always offline
};
export const OPTION_DEFAULTS = Object.fromEntries(Object.entries(OPTION_KINDS).map(([k, [d]]) => [k, d]));
const optionValue = (k, v) => { const [d, allowed] = OPTION_KINDS[k]; return allowed ? (allowed.includes(v) ? v : d) : typeof v === 'boolean' ? v : d; };
/** The allowed values of an option, or null for an on/off one. */
export const optionChoices = (k) => OPTION_KINDS[k]?.[1] || null;
export const opts = (() => {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('flowpatch.options') || '{}') || {}; } catch (_) {}
  return Object.fromEntries(Object.keys(OPTION_KINDS).map((k) => [k, optionValue(k, saved[k])]));
})();
const saveOptions = () => { try { localStorage.setItem('flowpatch.options', JSON.stringify(opts)); } catch (_) {} };
/** Change an option (a value it doesn't allow sets its default) and redraw. */
export function setOption(k, v) {
  if (!(k in OPTION_KINDS)) return;
  opts[k] = optionValue(k, v);
  saveOptions(); emit('options', k); emit('render');
}
export function resetOptions() {
  Object.assign(opts, OPTION_DEFAULTS);
  saveOptions(); emit('options'); emit('render');
}

// ---------- channel canvas labels ----------
// Like a device's canvas label: changes only how a channel appears in this design, never the device.
export const chLabel = (dev, side, num) => S.design.chLabels?.[dev]?.[side]?.[num] || '';
/** The name to show: the canvas label if set, else the channel name on the device. */
export const chShown = (dev, side, num, name) => chLabel(dev, side, num) || name;
export function setChLabel(dev, side, num, label) {
  const L = (S.design.chLabels ||= {});
  const m = ((L[dev] ||= { rx: {}, tx: {} })[side] ||= {});
  if (label && label.trim()) m[num] = label.trim(); else delete m[num];
  changed();
}

// ---------- pages ----------
export function switchPage(i) {
  if (i < 0 || i >= S.design.pages.length || i === S.design.page) return;
  emit('leave-page');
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
  emit('leave-page');
  checkpoint();
  S.design.pages.splice(i, 1);
  if (i < S.design.page) S.design.page--;
  S.design.page = Math.min(S.design.page, S.design.pages.length - 1);
  S.sel.objects.clear(); S.sel.wire = null; S.sel.pins = [];
  changed(); emit('selection'); emit('view');
}
export function movePage(i, dir) {
  const j = i + dir; const p = S.design.pages;
  if (j < 0 || j >= p.length) return;
  checkpoint();
  [p[i], p[j]] = [p[j], p[i]];
  if (S.design.page === i) S.design.page = j; else if (S.design.page === j) S.design.page = i;
  changed();
}
/** Does this device object show that side ('rx' inputs, 'tx' outputs)? A split device has a block for each. */
export const hasSide = (o, side) => !o.part || o.part === side;
/** Index of the first page (the current one preferred) where a device is placed; with side, where that side is. */
export function pageOfDevice(name, side) {
  const pages = S.design.pages;
  const has = (p) => p.objects.some((o) => o.type === 'device' && o.device === name && (!side || hasSide(o, side)));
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
  const onlineDante = S.net.devices.filter((d) => d.online && d.protocol !== 'avb').length;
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

/** Diff design vs network, scoped to receivers of devices placed in the design and present on the network.
 *  Changes that would break a locked wire are left out (and pushed into lockedOut, if given). */
export function computeDiff(lockedOut = []) {
  const changes = [];
  for (const name of placedDeviceNames()) {
    const d = netDevice(name);
    if (!d || !d.online || d.protocol === 'avb') continue; // AVB connections are read-only
    for (const c of d.rx) {
      const want = S.design.routes[rkey(name, c.num)] || null;
      if (want && isAvb(want.txDevice)) continue;
      const have = c.txDevice ? { txDevice: c.txDevice, txChannel: c.txChannel } : null;
      const differs = (want?.txDevice || null) !== (have?.txDevice || null) || (want?.txChannel || null) !== (have?.txChannel || null);
      if (!differs || isLocked(name)) continue;
      const ch = { rxDevice: name, rxChannel: c.num, rxName: c.name, txDevice: want?.txDevice || null, txChannel: want?.txChannel || null, from: have };
      if (lockBreakBy(ch)) lockedOut.push(ch); else changes.push(ch);
    }
  }
  return changes;
}

// ---------- undo ----------
// A step keeps the design as it was before (pages, routing, labels, colours, flags...), the mode it was made in,
// and for routing changes which inputs went from what to what (delta). Undoing a live step sends back only
// those inputs, and only where the network still has what the step set: changes made elsewhere since, and
// offline edits that were discarded by going live, are never pushed to the network.
const UNDO_KEYS = ['pages', 'page', 'routes', 'snapshots', 'flags', 'flagged', 'flagColors', 'chLabels', 'colors', 'colorWires', 'bundleWires', 'ackIssues'];
function snap() {
  const d = {};
  for (const k of UNDO_KEYS) if (S.design[k] !== undefined) d[k] = S.design[k];
  return { d: JSON.parse(JSON.stringify(d)), mode: S.mode, delta: null };
}
export function checkpoint() {
  S.history.push(snap()); if (S.history.length > 200) S.history.shift();
  S.future = [];
}
const sameRoute = (x, y) => (x?.txDevice || null) === (y?.txDevice || null) && (x?.txChannel || null) === (y?.txChannel || null);
/** The routing of one input as the step saw it: the network for online devices in Live mode, else the design. */
function routeNow(k) {
  const [dev, num] = splitKey(k);
  const r = S.mode === 'live' && netDevice(dev)?.online ? liveRoute(dev, num) : S.design.routes[k];
  return r ? { txDevice: r.txDevice, txChannel: r.txChannel } : null;
}
export async function undo() { return step(S.history, S.future, 'undo'); }
export async function redo() { return step(S.future, S.history, 'redo'); }
async function step(from, to, dir) {
  if (!from.length) return;
  const e = from[from.length - 1];
  const plan = routePlan(e, dir);
  if (plan.send.length && needsConfirm() && !(await confirmHook(plan.send, 'undo'))) return;
  if (from[from.length - 1] !== e) return; // history changed while the confirmation was open
  from.pop();
  to.push({ ...snap(), mode: e.mode, delta: e.delta });
  restore(e, plan);
}
/** What undoing (or redoing) step e does to routing: the design's new route table, and what to send (Live). */
function routePlan(e, dir) {
  const cur = S.design.routes;
  const next = { ...cur };
  if (S.mode === 'offline' && e.mode === 'offline') { // design-only editing: the whole table
    for (const k of Object.keys(next)) delete next[k];
    Object.assign(next, e.d.routes || {});
  } else if (e.delta && (S.mode === 'offline' || e.mode === 'live')) {
    for (const { k, a, b } of e.delta) {
      const [was, want] = dir === 'undo' ? [b, a] : [a, b];
      if (!sameRoute(routeNow(k), was)) continue; // changed since: leave it alone
      if (want) next[k] = { txDevice: want.txDevice, txChannel: want.txChannel }; else delete next[k];
    }
  }
  // locked devices and locked wires keep their routing
  for (const k of new Set([...Object.keys(cur), ...Object.keys(next)])) {
    const [dev, num] = splitKey(k);
    if (!isLocked(dev) && !lockBreakBy({ rxDevice: dev, rxChannel: num, txDevice: next[k]?.txDevice, txChannel: next[k]?.txChannel })) continue;
    if (cur[k]) next[k] = cur[k]; else delete next[k];
  }
  let send = S.mode === 'live' ? routeDiff(cur, next).filter((c) => netDevice(c.rxDevice)?.online) : [];
  if (send.length && S.net.readOnly) {
    toast(READ_ONLY_MSG, 'error');
    for (const c of send) { const k = rkey(c.rxDevice, c.rxChannel); if (cur[k]) next[k] = cur[k]; else delete next[k]; }
    send = [];
  }
  return { routes: next, send };
}
/** Routing changes between two route tables. */
function routeDiff(prev, next) {
  const changes = [];
  for (const k of new Set([...Object.keys(prev), ...Object.keys(next)])) {
    const a = prev[k], b = next[k];
    if ((a?.txDevice) !== (b?.txDevice) || (a?.txChannel) !== (b?.txChannel)) {
      const [dev, num] = splitKey(k);
      changes.push({ rxDevice: dev, rxChannel: num, txDevice: b?.txDevice || null, txChannel: b?.txChannel || null });
    }
  }
  return changes;
}
function restore(e, plan) {
  const v = e.d, d = S.design;
  // locked device blocks stay where they are, and stay placed
  const held = new Map();
  for (const p of d.pages) for (const o of p.objects) if (objLocked(o)) held.set(o.id, { o, page: p.id });
  for (const p of v.pages) {
    p.objects = p.objects.map((o) => (held.has(o.id) ? held.get(o.id).o : o));
    for (const { o, page } of held.values()) {
      if (page === p.id && !p.objects.some((x) => x.type === 'device' && x.device === o.device)) p.objects.push(o);
    }
  }
  for (const k of UNDO_KEYS) if (k !== 'routes' && k !== 'colors') { if (v[k] === undefined) delete d[k]; else d[k] = v[k]; }
  d.page = Math.min(Math.max(0, v.page || 0), d.pages.length - 1);
  d.snapshots ||= []; d.flags ||= {}; d.flagged ||= {}; d.flagColors ||= {}; d.chLabels ||= {};
  d.colors = { ...d.colors, ...(v.colors || {}) }; // colours given since keep theirs (they are assigned on first draw)
  d.routes = plan.routes;
  if (plan.send.length) {
    sendChanges(plan.send).then((r) => {
      const bad = (r.results || []).filter((x) => !x.ok);
      if (bad.length) toast(`${bad.length} routing change(s) failed: ${bad[0].error || 'see event log'}`, 'error');
    });
  }
  S.sel.objects.clear(); S.sel.wire = null; S.sel.pins = [];
  changed(); emit('selection'); emit('view');
}

// ---------- routing ----------
/** changes: [{rxDevice, rxChannel, txDevice|null, txChannel|null}] */
export const READ_ONLY_MSG = 'Read-only mode is on: FlowPatch will not change the network.';

// Confirmation mode: the app shell registers a dialog that resolves true (go ahead) or false.
let confirmHook = null;
export function setConfirmHook(fn) { confirmHook = fn; }
const needsConfirm = () => S.confirm && S.mode === 'live' && !!confirmHook;

/** opts.confirmed: the caller already showed the user a review of these exact changes. Returns false if cancelled.
 *  opts.also(changes): a design change made with the routes (same undo step), given the changes that went ahead. */
export async function applyRoutes(changes, { record = true, confirmed = false, also = null } = {}) {
  if (!changes.length) return;
  changes = withoutLocked(withoutAvb(changes));
  if (!changes.length) { emit('render'); return false; }
  if (S.mode === 'live' && S.net.readOnly) { toast(READ_ONLY_MSG, 'error'); return false; }
  if (!confirmed && needsConfirm()) {
    const live = changes.filter((c) => netDevice(c.rxDevice)?.online);
    if (live.length && !(await confirmHook(live, 'route'))) { emit('render'); return false; }
  }
  if (record) {
    checkpoint();
    S.history[S.history.length - 1].delta = changes.map((c) => {
      const k = rkey(c.rxDevice, c.rxChannel);
      return { k, a: routeNow(k), b: c.txDevice ? { txDevice: c.txDevice, txChannel: c.txChannel } : null };
    });
  }
  const keys = changes.map((c) => rkey(c.rxDevice, c.rxChannel));
  const was = flagsOf(keys);
  for (const c of changes) {
    const k = rkey(c.rxDevice, c.rxChannel);
    if (c.txDevice) S.design.routes[k] = { txDevice: c.txDevice, txChannel: c.txChannel };
    else delete S.design.routes[k];
  }
  if (also) also(changes);
  if (was.size) { // in live mode the network has not caught up yet: judge the flags by the routing as it will be
    const after = effectiveRoutes();
    for (const c of changes) {
      const k = rkey(c.rxDevice, c.rxChannel);
      if (c.txDevice) after.set(k, { txDevice: c.txDevice, txChannel: c.txChannel }); else after.delete(k);
    }
    pruneFlags(keys, was, after);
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

/** Undo steps refer to devices and channels by name: renames rewrite them too. */
function renameInHistory(fn, reKey, reRoute) {
  for (const e of [...S.history, ...S.future]) {
    fn(e.d);
    if (e.delta) e.delta = e.delta.map(({ k, a, b }) => ({ k: reKey(k), a: a && reRoute(a), b: b && reRoute(b) }));
  }
}

/** After a device is renamed on the network, carry the design along: objects, routes, cache, undo history. */
export function renameDeviceInDesign(oldName, newName) {
  renameDeviceIn(S.design, oldName, newName);
  const reKey = (k) => { const [dev, num] = splitKey(k); return dev === oldName ? rkey(newName, num) : k; };
  renameInHistory((d) => renameDeviceIn(d, oldName, newName), reKey, (r) => (r.txDevice === oldName ? { ...r, txDevice: newName } : r));
}
function renameDeviceIn(d, oldName, newName) {
  for (const p of d.pages || []) for (const o of p.objects) if (o.type === 'device' && o.device === oldName) o.device = newName;
  const routes = {};
  for (const [k, r] of Object.entries(d.routes || {})) {
    const [dev, num] = splitKey(k);
    routes[rkey(dev === oldName ? newName : dev, num)] = r.txDevice === oldName ? { ...r, txDevice: newName } : r;
  }
  d.routes = routes;
  for (const k of ['chLabels', 'colors']) if (d[k]?.[oldName] !== undefined) { d[k][newName] = d[k][oldName]; delete d[k][oldName]; }
  if (d.locks?.[oldName]) { d.locks[newName] = true; delete d.locks[oldName]; }
  const wl = {};
  for (const [k, l] of Object.entries(d.wireLocks || {})) {
    const [dev, num] = splitKey(k);
    wl[rkey(dev === oldName ? newName : dev, num)] = l.txDevice === oldName ? { ...l, txDevice: newName } : l;
  }
  d.wireLocks = wl;
  const fl = {}, fd = {};
  const reTx = (tk) => { const [dev, ch] = splitTxKey(tk); return dev === oldName ? txKey(newName, ch) : tk; };
  for (const [tk, name] of Object.entries(d.flags || {})) fl[reTx(tk)] = name;
  const fc = {};
  for (const [tk, c] of Object.entries(d.flagColors || {})) fc[reTx(tk)] = c;
  d.flagColors = fc;
  for (const [k, tk] of Object.entries(d.flagged || {})) { const [dev, num] = splitKey(k); fd[rkey(dev === oldName ? newName : dev, num)] = reTx(tk); }
  d.flags = fl; d.flagged = fd;
  if (d.cache?.[oldName]) { d.cache[newName] = d.cache[oldName]; delete d.cache[oldName]; }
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

/** After a transmit channel is renamed, point design routes (and snapshots, locks, flags, undo history) at the new name. */
export function renameTxChannelInDesign(device, oldName, newName) {
  renameTxIn(S.design, device, oldName, newName);
  renameInHistory((d) => renameTxIn(d, device, oldName, newName), (k) => k,
    (r) => (r.txDevice === device && r.txChannel === oldName ? { ...r, txChannel: newName } : r));
}
function renameTxIn(d, device, oldName, newName) {
  const fix = (r) => { if (r && r.txDevice === device && r.txChannel === oldName) r.txChannel = newName; };
  Object.values(d.routes || {}).forEach(fix);
  Object.values(d.wireLocks || {}).forEach(fix);
  for (const sn of d.snapshots || []) Object.values(sn.routes || {}).forEach(fix);
  const from = txKey(device, oldName), to = txKey(device, newName);
  if (d.flags?.[from] !== undefined) { d.flags[to] = d.flags[from]; delete d.flags[from]; }
  if (d.flagColors?.[from] !== undefined) { d.flagColors[to] = d.flagColors[from]; delete d.flagColors[from]; }
  for (const k of Object.keys(d.flagged || {})) if (d.flagged[k] === from) d.flagged[k] = to;
}

// ---------- signal flags ----------
// Q-SYS-style: a named flag on an output stands in for its wires. design.flags names an output's flag;
// design.flagged marks an input whose connection is drawn as a flag, and to which source (so a re-patch to
// another source draws a normal wire again).
export const txKey = (dev, ch) => `${dev}\u0001${ch}`;
export const splitTxKey = (tk) => { const i = tk.indexOf('\u0001'); return [tk.slice(0, i), tk.slice(i + 1)]; };
export const flagName = (dev, ch) => S.design.flags?.[txKey(dev, ch)] || '';
/** Is this route (rx key -> {txDevice, txChannel}) drawn as a flag? */
export const isFlagRoute = (k, r) => !!r && S.design.flagged?.[k] === txKey(r.txDevice, r.txChannel);
/** The output (tx key) that already uses this flag name, other than `except`. Names are unique, case aside. */
export function flagOwner(name, except) {
  const n = String(name).trim().toLowerCase();
  return Object.keys(S.design.flags || {}).find((tk) => tk !== except && S.design.flags[tk].trim().toLowerCase() === n) || null;
}
/** A free flag name for an output: its canvas label (or channel name), with the device added if taken. */
export function defaultFlagName(dev, ch) {
  const c = deviceInfo(dev).tx.find((x) => x.name === ch);
  const base = (c && chLabel(dev, 'tx', c.num)) || ch, own = txKey(dev, ch);
  if (!flagOwner(base, own)) return base;
  const alt = `${base} · ${dev}`;
  for (let i = 1; ; i++) if (!flagOwner(i > 1 ? `${alt} ${i}` : alt, own)) return i > 1 ? `${alt} ${i}` : alt;
}
/** A flag's colour: the one set for it, else its source device's colour (when wires are coloured by source). */
export function flagColor(tk) {
  return S.design.flagColors?.[tk] || (colorWires() ? deviceColor(splitTxKey(tk)[0]) : null);
}
/** Set an output flag's own colour, or clear it (null) to follow its source device again. Caller checkpoints. */
export function setFlagColor(tk, color) {
  S.design.flagColors ||= {};
  if (color) S.design.flagColors[tk] = color; else delete S.design.flagColors[tk];
}
/** Name (or rename) an output's flag. Caller checkpoints. */
export function setFlagName(dev, ch, name) {
  S.design.flags ||= {};
  S.design.flags[txKey(dev, ch)] = name.trim();
}
/** Draw routes as flags: [{rxDevice, rxChannel, txDevice, txChannel}] (route changes or current routes). Caller checkpoints. */
export function flagRoutes(list) {
  S.design.flags ||= {}; S.design.flagged ||= {};
  for (const c of list) {
    if (!c.txDevice) continue;
    const tk = txKey(c.txDevice, c.txChannel);
    S.design.flags[tk] ||= defaultFlagName(c.txDevice, c.txChannel);
    S.design.flagged[rkey(c.rxDevice, c.rxChannel)] = tk;
  }
}
/** Draw these inputs' connections as wires again. An output left with no flag routes loses its flag
 *  (unless keepNames). Caller checkpoints. */
export function unflagRoutes(keys, keepNames = false) {
  const touched = new Set();
  for (const k of keys) { if (S.design.flagged?.[k]) touched.add(S.design.flagged[k]); delete S.design.flagged?.[k]; }
  if (keepNames) return;
  const routes = effectiveRoutes();
  for (const tk of touched) if (![...routes].some(([k, r]) => isFlagRoute(k, r) && txKey(r.txDevice, r.txChannel) === tk)) { delete S.design.flags[tk]; delete S.design.flagColors?.[tk]; }
}
/** The output flags these inputs show now (before a routing change). */
export const flagsOf = (keys) => new Set(keys.map((k) => S.design.flagged?.[k]).filter(Boolean));
/** After these inputs were re-patched or disconnected: an input no longer fed by its flag's output stops
 *  showing that flag, and an output flag (of `was`) left with nothing connected through it is removed.
 *  A flag added to an output before anything uses it is never in `was`, so it stays. Caller checkpoints. */
export function pruneFlags(keys, was, after = effectiveRoutes()) {
  const fl = S.design.flagged || {};
  for (const k of keys) {
    const r = after.get(k);
    if (fl[k] && !(r && txKey(r.txDevice, r.txChannel) === fl[k])) delete fl[k];
  }
  for (const tk of was) {
    if (![...after].some(([k, r]) => isFlagRoute(k, r) && txKey(r.txDevice, r.txChannel) === tk)) { delete S.design.flags?.[tk]; delete S.design.flagColors?.[tk]; }
  }
}
/** Remove an output's flag: its flag routes are drawn as wires again. Caller checkpoints. */
export function removeFlag(tk) {
  for (const k of Object.keys(S.design.flagged || {})) if (S.design.flagged[k] === tk) delete S.design.flagged[k];
  delete S.design.flags?.[tk];
  delete S.design.flagColors?.[tk];
}

// ---------- persistence ----------
let saveTimer;
export function changed() {
  emit('render');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => localStorage.setItem('flowpatch.design', JSON.stringify(S.design)), 300);
}

export function loadDesign(obj) {
  // 'patchbay-design': files saved before the app was renamed FlowPatch; 'signalflow-design': saved by 0.14.0,
  // which was released as SignalFlow
  if (!obj || !['flowpatch-design', 'patchbay-design', 'signalflow-design'].includes(obj.format)) throw new Error('Not a FlowPatch design file');
  const o = { ...obj, format: 'flowpatch-design' };
  if (!o.pages) { // v1 files: one canvas
    o.pages = [{ ...newPage('Page 1'), objects: o.objects || [], view: o.view || { x: 60, y: 40, k: 1 } }];
    o.page = 0;
  }
  delete o.objects; delete o.view;
  cleanDesign(o);
  const d = newDesign();
  for (const k of Object.keys(d)) if (o[k] === undefined) o[k] = d[k];
  o.version = 2;
  o.page = Math.min(Math.max(0, o.page || 0), o.pages.length - 1);
  emit('leave-page');
  S.design = withPageAccessors(o);
  S.history = []; S.future = [];
  S.sel.objects.clear(); S.sel.wire = null; S.sel.pins = [];
}

// A design file (or the saved copy in the browser) can hold anything: keep only values of the expected kind,
// so nothing from a file can end up as markup or break drawing.
const HEX = /^#[0-9a-f]{6}$/i;
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const numOr = (v, def) => (typeof v === 'number' && Number.isFinite(v) ? v : def);
const strOr = (v, def = '') => (typeof v === 'string' ? v : def);
const isRoute = (r) => isObj(r) && typeof r.txDevice === 'string' && typeof r.txChannel === 'string';
const cleanRoute = (r) => ({ txDevice: r.txDevice, txChannel: r.txChannel });
const isRKey = (k) => /^[^\u0001]+\u0001\d+$/.test(k);
function cleanMap(m, keep, fix = (v) => v) {
  const out = {};
  if (isObj(m)) for (const [k, v] of Object.entries(m)) if (keep(v, k)) out[k] = fix(v);
  return out;
}
/** One canvas object (also used for pasted objects). Returns null if it is not one. */
export function cleanObject(o, ids = new Set()) {
  if (!isObj(o) || !['device', 'text', 'group'].includes(o.type)) return null;
  if (o.type === 'device' && (typeof o.device !== 'string' || !o.device)) return null;
  let id = typeof o.id === 'string' && /^[\w-]{1,40}$/.test(o.id) ? o.id : uid();
  while (ids.has(id)) id = uid();
  ids.add(id);
  const c = { ...o, id, x: numOr(o.x, 0), y: numOr(o.y, 0) };
  if (o.type === 'text') { c.text = strOr(o.text, String(o.text ?? '')); c.size = Math.min(96, Math.max(8, numOr(o.size, 16))); }
  if (o.type === 'group') { c.label = strOr(o.label, 'Group'); c.w = Math.max(120, numOr(o.w, 560)); c.h = Math.max(60, numOr(o.h, 360)); }
  if (o.type === 'device') {
    if (o.label != null) c.label = strOr(o.label, String(o.label));
    if (c.show !== 'used' && c.show !== 'all') delete c.show;
    if (c.wires !== 'labels' && c.wires !== 'lines') delete c.wires;
    if (c.part !== 'rx' && c.part !== 'tx') delete c.part;
  }
  if ('color' in c && !HEX.test(c.color)) delete c.color;
  return c;
}
function cleanDesign(o) {
  const ids = new Set(), pageIds = new Set();
  o.pages = (Array.isArray(o.pages) ? o.pages : []).filter(isObj).map((p, i) => {
    let id = typeof p.id === 'string' && /^[\w-]{1,40}$/.test(p.id) && !pageIds.has(p.id) ? p.id : uid();
    pageIds.add(id);
    const v = isObj(p.view) ? p.view : {};
    return { ...p, id, name: strOr(p.name, `Page ${i + 1}`), objects: (Array.isArray(p.objects) ? p.objects : []).map((x) => cleanObject(x, ids)).filter(Boolean),
      view: { x: numOr(v.x, 60), y: numOr(v.y, 40), k: Math.min(3, Math.max(0.15, numOr(v.k, 1))) } };
  });
  if (!o.pages.length) o.pages = [newPage('Page 1')];
  o.page = Math.trunc(numOr(o.page, 0));
  o.name = strOr(o.name, 'Untitled design');
  o.routes = cleanMap(o.routes, (r, k) => isRKey(k) && isRoute(r), cleanRoute);
  o.wireLocks = cleanMap(o.wireLocks, (r, k) => isRKey(k) && isRoute(r), cleanRoute);
  o.locks = cleanMap(o.locks, (v) => v === true);
  o.colors = cleanMap(o.colors, (v) => typeof v === 'string' && HEX.test(v));
  o.flags = cleanMap(o.flags, (v, k) => typeof v === 'string' && k.includes('\u0001'));
  o.flagged = cleanMap(o.flagged, (v, k) => typeof v === 'string' && isRKey(k));
  o.flagColors = cleanMap(o.flagColors, (v, k) => typeof v === 'string' && HEX.test(v) && k.includes('\u0001'));
  o.ackIssues = cleanMap(o.ackIssues, (v) => v === true);
  o.chLabels = cleanMap(o.chLabels, isObj, (m) => ({ rx: cleanMap(m.rx, (v) => typeof v === 'string'), tx: cleanMap(m.tx, (v) => typeof v === 'string') }));
  const chans = (a) => (Array.isArray(a) ? a : []).filter((c) => isObj(c) && Number.isInteger(c.num)).map((c) => ({ num: c.num, name: strOr(c.name, String(c.num)) }));
  o.cache = cleanMap(o.cache, isObj, (c) => ({ model: strOr(c.model), ip: strOr(c.ip), ...(c.protocol === 'avb' ? { protocol: 'avb' } : {}), tx: chans(c.tx), rx: chans(c.rx) }));
  o.snapshots = (Array.isArray(o.snapshots) ? o.snapshots : []).filter(isObj).map((sn, i) => ({
    id: typeof sn.id === 'string' && /^[\w-]{1,40}$/.test(sn.id) ? sn.id : uid(), name: strOr(sn.name, `Snapshot ${i + 1}`), created: numOr(sn.created, 0),
    devices: (Array.isArray(sn.devices) ? sn.devices : []).filter((n) => typeof n === 'string'),
    routes: cleanMap(sn.routes, (r, k) => isRKey(k) && (r === null || isRoute(r)), (r) => r && cleanRoute(r)),
  }));
  for (const k of ['colorWires', 'bundleWires']) if (typeof o[k] !== 'boolean') delete o[k];
}

export function toast(msg, level = 'info') { emit('toast', { msg, level }); }
