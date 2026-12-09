// Tesira-style design canvas: device objects with RX (input) / TX (output) nodes, wires = Dante subscriptions.
import { clockOf , isLocked, objLocked, toast, chLabel, deviceColor, colorWires, lockBroken, txKey, splitTxKey, flagName, flagColor, isFlagRoute, flagRoutes, unflagRoutes, hasSide, opts } from './state.js';
import { S, emit, on, deviceInfo, effectiveRoutes, rkey, splitKey, applyRoutes, checkpoint, changed, uid, netDevice, pageOfDevice, switchPage, placedDeviceNames, cleanObject } from './state.js';

const W = 240, HEAD = 36, ROW = 17, PAD = 6, GRID = 10;
const NS = 'http://www.w3.org/2000/svg';
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const snap = (v) => (opts.snap ? Math.round(v / GRID) * GRID : Math.round(v));

let svg, world, layers, drag = null, spaceDown = false, hoverPin = null, hoverFlag = null;

export function initCanvas(el) {
  svg = el;
  svg.innerHTML = `
    <defs>
      <pattern id="grid-s" width="10" height="10" patternUnits="userSpaceOnUse"><path d="M10 0H0V10" fill="none" stroke="var(--grid-minor)" stroke-width="0.5"/></pattern>
      <pattern id="grid" width="100" height="100" patternUnits="userSpaceOnUse"><rect width="100" height="100" fill="url(#grid-s)"/><path d="M100 0H0V100" fill="none" stroke="var(--grid-major)" stroke-width="1"/></pattern>
    </defs>
    <g id="world">
      <rect id="bg" x="-50000" y="-50000" width="100000" height="100000" fill="url(#grid)"/>
      <g id="l-groups"></g><g id="l-wires"></g><g id="l-trace"></g><g id="l-objects"></g><g id="l-overlay"></g>
    </g>`;
  world = svg.querySelector('#world');
  layers = { groups: svg.querySelector('#l-groups'), wires: svg.querySelector('#l-wires'), trace: svg.querySelector('#l-trace'), objects: svg.querySelector('#l-objects'), overlay: svg.querySelector('#l-overlay') };

  // Pointer events cover mouse, touch (tablets, Android, Pi touchscreens) and pen.
  svg.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', onPointerUp);
  svg.addEventListener('wheel', onWheel, { passive: false });
  svg.addEventListener('dblclick', onDbl);
  svg.addEventListener('contextmenu', onContext);
  svg.addEventListener('pointerleave', () => { if (!drag) moveEv = null; hideInfo(); }); // a hover move still waiting for its frame would show the card again
  on('view', () => hideInfo()); on('set-view', () => hideInfo());
  svg.addEventListener('dragover', (e) => e.preventDefault());
  svg.addEventListener('drop', onDrop);
  window.addEventListener('keydown', (e) => { if (e.code === 'Space' && !isTyping(e)) { spaceDown = true; svg.classList.add('panning'); } });
  window.addEventListener('keyup', (e) => { if (e.code === 'Space') { spaceDown = false; svg.classList.remove('panning'); } });
  window.addEventListener('blur', () => { spaceDown = false; svg.classList.remove('panning'); });
  on('set-view', (v) => { if (v === 'canvas' && fitPending) { fitPending = false; setTimeout(zoomToFit, 0); } });
  on('render', render);
  on('leave-page', () => closeFocus());
}

const isTyping = (e) => /INPUT|TEXTAREA|SELECT/.test(e.target.tagName) || e.target.isContentEditable;

// ---------- geometry ----------
// Channel usage is computed once per render pass (blocks set to "connected only" depend on it).
let usageCache = null;
function usage() {
  if (usageCache) return usageCache;
  const rx = new Set(), tx = new Set();
  for (const [k, r] of effectiveRoutes()) { const [d, n] = splitKey(k); rx.add(`${d}|${n}`); tx.add(`${r.txDevice}|${r.txChannel}`); }
  return (usageCache = { rx, tx });
}
/** Channels drawn for a device object: all, or only connected ones when the block is collapsed.
 *  A split device's inputs block has no outputs, and its outputs block no inputs. */
export function visibleChans(o, d) {
  const rx = o.part === 'tx' ? [] : d.rx, tx = o.part === 'rx' ? [] : d.tx;
  if (o.show !== 'used') return { rx, tx };
  const u = usage();
  return { rx: rx.filter((c) => u.rx.has(`${d.name}|${c.num}`)), tx: tx.filter((c) => u.tx.has(`${d.name}|${c.name}`)) };
}

export function objSize(o) {
  if (o.type === 'device') {
    const v = visibleChans(o, deviceInfo(o.device));
    const rows = Math.max(v.rx.length, v.tx.length, 1);
    return { w: blockW(o), h: HEAD + PAD * 2 + rows * ROW };
  }
  if (o.type === 'text') return { w: Math.max(40, (o.text || '').length * (o.size || 16) * 0.58), h: (o.size || 16) * 1.4 };
  return { w: o.w, h: o.h };
}
function pinPos(o, side, num) {
  const v = visibleChans(o, deviceInfo(o.device));
  const i = (side === 'rx' ? v.rx : v.tx).findIndex((c) => c.num === num);
  if (i < 0) return null;
  return { x: o.x + (side === 'rx' ? 0 : blockW(o)), y: o.y + HEAD + PAD + i * ROW + ROW / 2 };
}
function toWorld(e) {
  const r = svg.getBoundingClientRect(); const v = S.design.view;
  return { x: (e.clientX - r.left - v.x) / v.k, y: (e.clientY - r.top - v.y) / v.k };
}
const objById = (id) => objs().find((o) => o.id === id);
/** The block of a device on this page; with side ('rx'/'tx'), the block showing that side (a split device has two). */
const deviceObj = (name, side) => objs().find((o) => o.type === 'device' && o.device === name && (!side || hasSide(o, side)));

// ---------- expanded view ----------
// Two devices side by side, large, with every channel shown. Only the wires between them are drawn (their
// flags too, as wires); connections to other devices show as labels. The blocks are stand-ins: nothing in the
// design moves, and closing (Esc) returns to the page as it was. Routing works as everywhere else.
const FW = 320, FGAP = 240;
let focus = null; // { ids: [left, right] (object ids on this page), saved: the page's view }
const blockW = (o) => o.fw || W;
function focusObjs() {
  const [a, b] = focus.ids.map((id) => S.design.objects.find((o) => o.id === id));
  if (a?.type !== 'device' || b?.type !== 'device') return null;
  const whole = ({ part, ...o }, x) => ({ ...o, x, y: 0, show: 'all', wires: 'lines', fw: FW }); // a split device shows whole here
  return [whole(a, 0), whole(b, FW + FGAP)];
}
/** Objects drawn and hit-tested: the expanded view's two blocks, or the page. */
const objs = () => (focus && focusObjs()) || S.design.objects;
/** [left device, right device] while the expanded view is open, else null. */
export const focusInfo = () => (focus && focusObjs()?.map((o) => o.device)) || null;
/** Open the expanded view of two device objects (ids). The one that feeds the other more goes on the left. */
export function openFocus(ids) {
  const list = ids.map((id) => S.design.objects.find((o) => o.id === id));
  if (list.length !== 2 || list.some((o) => o?.type !== 'device') || list[0].device === list[1].device) return false;
  const routes = [...effectiveRoutes()];
  const feeds = (tx, rx) => routes.filter(([k, r]) => r.txDevice === tx && splitKey(k)[0] === rx).length;
  const [a, b] = list;
  const order = feeds(b.device, a.device) > feeds(a.device, b.device) ? [b, a] : [a, b];
  if (!focus) focus = { ids: [], saved: S.design.view };
  focus.ids = order.map((o) => o.id);
  S.sel.objects.clear(); S.sel.wire = null; S.sel.pins = [];
  hideInfo();
  fitFocus();
  emit('focus'); emit('selection');
  return true;
}
export function swapFocus() {
  if (!focus) return;
  focus.ids.reverse(); S.sel.pins = [];
  render(); emit('focus'); emit('selection');
}
export function closeFocus() {
  if (!focus) return;
  const saved = focus.saved; focus = null;
  S.design.view = saved;
  S.sel.objects.clear(); S.sel.wire = null; S.sel.pins = [];
  hideInfo();
  render(); emit('focus'); emit('view'); emit('selection');
}
/** Fit the two blocks to the width of the canvas, from the top, with room for the labels beside them
 *  when the canvas is wide enough (else the blocks get the space: pan sideways to read the labels). */
function fitFocus() {
  const r = svg.getBoundingClientRect();
  const fit = (m) => (r.width - 24) / (FW * 2 + FGAP + 2 * m);
  const m = fit(170) >= 0.9 ? 170 : 24;
  const k = Math.min(1.8, Math.max(0.25, fit(m)));
  S.design.view = { k, x: (r.width - (FW * 2 + FGAP) * k) / 2, y: 64 };
  render(); emit('view');
}

/** Arrowheads showing signal direction: one entering the input, one on the long vertical run. */
function wireArrows(a, b, stagger) {
  const tri = (x, y, dir) => {
    if (dir === 'r') return `M${x - 5} ${y - 3.5}L${x + 1} ${y}L${x - 5} ${y + 3.5}Z`;
    if (dir === 'd') return `M${x - 3.5} ${y - 4}L${x} ${y + 2}L${x + 3.5} ${y - 4}Z`;
    return `M${x - 3.5} ${y + 4}L${x} ${y - 2}L${x + 3.5} ${y + 4}Z`;
  };
  let s = tri(b.x - 6, b.y, 'r');
  const dy = b.y - a.y;
  if (b.x - a.x > 40 && Math.abs(dy) > 36) s += tri(Math.round(a.x + (b.x - a.x) / 2 + stagger), (a.y + b.y) / 2, dy > 0 ? 'd' : 'u');
  return s;
}

function wirePath(a, b, stagger) {
  const dx = b.x - a.x;
  if (dx > 40) {
    const xm = Math.round(a.x + dx / 2 + stagger);
    return `M${a.x} ${a.y}H${xm}V${b.y}H${b.x}`;
  }
  const out = a.x + 18 + Math.abs(stagger), inn = b.x - 18 - Math.abs(stagger);
  const ym = (a.y + b.y) / 2 + (Math.abs(b.y - a.y) < 30 ? 60 : 0);
  return `M${a.x} ${a.y}H${out}V${ym}H${inn}V${b.y}H${b.x}`;
}

// ---------- wire bundles ----------
// Many wires between the same two devices are drawn as one thick trunk with a channel count, fanning out to
// each node at both ends. Click a trunk to show its wires separately (click the count badge to bundle them again).
// Hovering a node or a fanned wire traces its full route and fades the other wires.
/** Split wires ({txNum, rxNum}) between two devices into runs in sequence: n -> m, n+1 -> m+1, ...
 *  An output that also feeds another input doesn't break the run it belongs to. */
export function seqRuns(list) {
  const sorted = [...list].sort((a, b) => a.txNum - b.txNum || a.rxNum - b.rxNum);
  const runs = [], open = new Map(); // "tx|rx" the next wire would need -> run
  for (const w of sorted) {
    const key = `${w.txNum}|${w.rxNum}`, run = open.get(key);
    if (run) { open.delete(key); run.push(w); } else runs.push([w]);
    open.set(`${w.txNum + 1}|${w.rxNum + 1}`, run || runs[runs.length - 1]);
  }
  return runs;
}
export const bundlesOn = () => S.design.bundleWires !== false;
const expanded = new Set();          // bundle ids drawn as separate wires (this session only)
let bundleMap = new Map();           // bundle id -> { tx, rx, keys }
let geom = new Map();                // route key -> { a, b } of every wire drawn as a line
const bundleId = (tx, rx) => `${tx}\u0001${rx}`;
export const bundleInfo = (id) => bundleMap.get(id) || null;
export const bundleOfWire = (k) => [...bundleMap.entries()].find(([, b]) => b.keys.includes(k))?.[0] || null;
export const isExpanded = (id) => expanded.has(id);
export function toggleBundle(id, open = !expanded.has(id)) { if (open) expanded.add(id); else expanded.delete(id); render(); }
const STATE_RANK = { error: 5, offline: 4, pending: 3, warn: 2, ok: 1, none: 0 };
function fanOut(a, p, c) { return `M${a.x} ${a.y}H${a.x + 12}C${a.x + 12 + c * 0.55} ${a.y} ${p.x - c * 0.55} ${p.y} ${p.x} ${p.y}`; }
function fanIn(q, b, c) { return `M${q.x} ${q.y}C${q.x + c * 0.55} ${q.y} ${b.x - 12 - c * 0.55} ${b.y} ${b.x - 12} ${b.y}H${b.x}`; }
function trunkPath(p, q, below) {
  if (q.x - p.x > 30) { const xm = Math.round((p.x + q.x) / 2); return { d: `M${p.x} ${p.y}H${xm}V${q.y}H${q.x}`, mid: { x: xm, y: (p.y + q.y) / 2 } }; }
  const out = p.x + 24, inn = q.x - 24;
  return { d: `M${p.x} ${p.y}H${out}V${below}H${inn}V${q.y}H${q.x}`, mid: { x: (out + inn) / 2, y: below } };
}
/** "Mic 1" + "Mic 8" -> "Mic 1–8"; otherwise "Kick – Snare". */
function rangeText(a, b) {
  if (a === b) return a;
  const m1 = /^(.*?)(\d+)$/.exec(a), m2 = /^(.*?)(\d+)$/.exec(b);
  return m1 && m2 && m1[1] === m2[1] ? `${a}–${m2[2]}` : `${trunc(a, 14)} – ${trunc(b, 14)}`;
}
const chText = (dev, side, num) => chLabel(dev, side, num) || (deviceInfo(dev)[side] || []).find((c) => c.num === num)?.name || `${num}`;
const countBadge = (x, y, text, cls, id, title) => {
  const w = text.length * 6.6 + 12;
  return `<g class="bcount${cls}" data-kind="bundle" data-bundle="${esc(id)}" transform="translate(${x} ${y})"><title>${esc(title)}</title><rect x="${-w / 2}" y="-8.5" width="${w}" height="17" rx="8.5"/><text y="4">${esc(text)}</text></g>`;
};

// Identify: the device's block flashes for a few seconds (alongside its LEDs on real hardware).
const identifying = new Map(); // device name -> until (ms)
export function flashDevice(name) {
  identifying.set(name, Date.now() + 4000);
  render(); setTimeout(() => { identifying.delete(name); render(); }, 4100);
}

/** Padlock badge (locked wires; broken = the locked source is no longer what feeds the input). */
const padlock = (x, y, broken, title) => `<g class="padlock${broken ? ' broken' : ''}" transform="translate(${x} ${y})">${title ? `<title>${esc(title)}</title>` : ''}<rect class="pl-bg" x="-6.5" y="-6.5" width="13" height="13" rx="3"/><path class="pl-sh" d="M-2.2 -0.6V-2.4a2.2 2.2 0 0 1 4.4 0V-0.6"/><rect class="pl-body" x="-3.4" y="-0.8" width="6.8" height="5" rx="1"/></g>`;

// ---------- signal flags ----------
let measureCtx = null;
const widthCache = new Map();
function textW(s) {
  let w = widthCache.get(s);
  if (w === undefined) {
    measureCtx ||= document.createElement('canvas').getContext('2d');
    measureCtx.font = `600 9.5px ${getComputedStyle(svg).fontFamily || 'sans-serif'}`;
    w = Math.ceil(measureCtx.measureText(s).width);
    widthCache.set(s, w);
  }
  return w;
}
/** A labelled flag in place of a wire, pointing the way the signal flows: an input's flag ends at its node,
 *  an output's starts at its node. count: inputs using an output's flag (0 = none yet, drawn dashed). */
function flagEl({ side, x, y, name, count, state, color, sel, data }) {
  const text = trunc(name, 24) + (count > 1 ? `  ×${count}` : '');
  const w = textW(text) + 12, H = 6.5, P = 7;
  let body, cx, stem, total;
  if (side === 'rx') {
    const tip = x - 8;
    body = `M${tip} ${y}L${tip - P} ${y - H}H${tip - P - w}V${y + H}H${tip - P}Z`; cx = tip - P - w / 2; stem = `M${tip} ${y}H${x - 4}`;
  } else {
    const st = x + 8;
    body = `M${st} ${y - H}H${st + w}L${st + w + P} ${y}L${st + w} ${y + H}H${st}Z`; cx = st + w / 2; stem = `M${x + 4} ${y}H${st}`;
  }
  total = w + P + 8;
  const cls = `flag ${side} st-${state}${count === 0 ? ' unused' : ''}${sel ? ' selected' : ''}${color ? ' colored' : ''}`;
  return { w: total, html: `<g class="${cls}"${color ? ` style="--fc:${color}"` : ''} data-kind="flag" data-side="${side}" data-flag="${esc(name)}" ${data}><path class="fstem" d="${stem}"/><path class="fbody" d="${body}"/><text x="${cx}" y="${y + 3.3}" text-anchor="middle">${esc(text)}</text></g>` };
}
/** Light up every flag of one source (hover), or none. */
let hotTx = null;
function hotFlags(tk) {
  if (tk === hotTx) return;
  hotTx = tk;
  layers.objects.querySelectorAll('.flag').forEach((el) => el.classList.toggle('hot', !!tk && el.dataset.tx === tk));
}
/** Connect inputs [{dev, num}] to the output behind a flag, drawn as that flag. */
export function connectToFlag(inputs, tk) {
  const [txDevice, txChannel] = splitTxKey(tk);
  S.sel.pins = [];
  return applyRoutes(inputs.map(({ dev, num }) => ({ rxDevice: dev, rxChannel: num, txDevice, txChannel })), { also: flagRoutes });
}

// ---------- render ----------
let moving = false; // set by moveRender while blocks are dragged
const drawnAt = new Map(); // object id -> where its block was last drawn
/** Redraws the canvas while blocks are dragged: everything but the blocks, which slide (see render). */
function moveRender() { moving = true; try { render(); } finally { moving = false; } }
export function render() {
  if (!svg) return;
  if (focus && !focusObjs()) { const v = focus.saved; focus = null; S.design.view = v; emit('focus'); } // a block went away (undo)
  usageCache = null; infoKey = '';
  const v = S.design.view;
  world.setAttribute('transform', `translate(${v.x} ${v.y}) scale(${v.k})`);
  const routes = effectiveRoutes();
  const selPins = new Set(S.sel.pins.map((p) => `${p.obj}|${p.side}|${p.num}`));
  const pageName = (name, side) => { const i = pageOfDevice(name, side); return i >= 0 && i !== S.design.page ? S.design.pages[i].name : null; };

  // groups
  let g = '';
  for (const o of objs().filter((x) => x.type === 'group')) {
    const sel = S.sel.objects.has(o.id) ? ' selected' : '';
    g += `<g class="obj group${sel}" data-kind="obj" data-id="${o.id}">
      <rect class="group-box" x="${o.x}" y="${o.y}" width="${o.w}" height="${o.h}" rx="6" style="--gc:${o.color || '#6b8fb8'}"/>
      <text class="group-label" x="${o.x + 10}" y="${o.y + 20}">${esc(o.label)}</text>
      <rect class="resize" data-kind="resize" data-id="${o.id}" x="${o.x + o.w - 12}" y="${o.y + o.h - 12}" width="12" height="12"/></g>`;
  }
  layers.groups.innerHTML = g;

  const selDevs = new Set([...S.sel.objects].map(objById).filter((o) => o?.type === 'device').map((o) => o.device));
  // wires; routes that are not drawn as lines become labels at one or both ends
  const connectedRx = new Set(), connectedTx = new Set();
  const rxTags = new Map();  // "dev|num" -> {text, state, target}
  const badged = new Set();  // locked wires drawn as lines carry their padlock on the wire itself
  const txTags = new Map();  // "dev|num" -> [{text, target}]
  const flagIn = new Map();  // "dev|num" -> {k, r, name}: inputs whose connection is drawn as a flag
  const flagOut = new Map(); // "dev|num" -> [route]: an output's flag routes (any page)
  let w = '';
  const lines = []; // wires drawn as lines: grouped into bundles below
  const lineTx = new Set(); // "dev|num": outputs with a wire drawn as a line (their labels sit above it)
  for (const [k, r] of routes) {
    const [rxDev, rxNum] = splitKey(k);
    const ro = deviceObj(rxDev, 'rx'), to = deviceObj(r.txDevice, 'tx');
    const txc = deviceInfo(r.txDevice).tx.find((c) => c.name === r.txChannel);
    if (ro) connectedRx.add(`${rxDev}|${rxNum}`);
    if (to && txc) connectedTx.add(`${r.txDevice}|${txc.num}`);
    if (isFlagRoute(k, r) && !(focus && ro && to)) { // the expanded view draws its two devices' connections as wires
      if (ro) flagIn.set(`${rxDev}|${rxNum}`, { k, r, name: flagName(r.txDevice, r.txChannel) || r.txChannel });
      if (to && txc) { const key = `${r.txDevice}|${txc.num}`; if (!flagOut.has(key)) flagOut.set(key, []); flagOut.get(key).push(r); }
      continue;
    }
    const asLabels = (ro && ro.wires === 'labels') || (to && to.wires === 'labels');
    if (ro && to && txc && !asLabels) {
      const a = pinPos(to, 'tx', txc.num), b = pinPos(ro, 'rx', rxNum);
      if (a && b) { lines.push({ k, r, a, b, rxDev, ro, to, txNum: txc.num, rxNum }); lineTx.add(`${r.txDevice}|${txc.num}`); continue; }
    }
    // label at the receiving end
    if (ro) {
      const where = !to ? pageName(r.txDevice, 'tx') : null;
      rxTags.set(`${rxDev}|${rxNum}`, { text: `${S.design.wireLocks?.[k] && !lockBroken(k, routes) ? '🔒 ' : ''}${r.txDevice} · ${r.txChannel}${where ? ` (${where})` : ''}`, state: r.state, target: r.txDevice, color: colorWires() && r.state === 'ok' ? deviceColor(r.txDevice) : null });
    }
    // label at the sending end, when the receiver is in the design (this page as labels, or another page)
    if (to && txc && (ro || pageName(rxDev, 'rx') || (focus && pageOfDevice(rxDev, 'rx') >= 0))) {
      const key = `${r.txDevice}|${txc.num}`;
      if (!txTags.has(key)) txTags.set(key, []);
      const where = !ro ? pageName(rxDev, 'rx') : null;
      txTags.get(key).push({ text: `${rxDev} · ${rxNum}${where ? ` (${where})` : ''}`, target: rxDev });
    }
  }
  // with a device selected, its outgoing and incoming wires stand out in two colours
  const dirOf = (tx, rx) => (selDevs.size ? (selDevs.has(tx) && selDevs.has(rx) ? ' sel-both' : selDevs.has(tx) ? ' sel-out' : selDevs.has(rx) ? ' sel-in' : ' sel-other') : '');
  const groups = new Map();
  for (const l of lines) { const id = bundleId(l.r.txDevice, l.rxDev); if (!groups.has(id)) groups.set(id, []); groups.get(id).push(l); }
  bundleMap = new Map(); geom = new Map();
  let trunks = '', badges = '';
  const wireEl = (l, d, arrows, extra = '') => {
    const { k, r, b } = l;
    const wc = colorWires() ? deviceColor(r.txDevice) : null; // wires inherit the source device's colour
    const locked = S.design.wireLocks?.[k] && !lockBroken(k, routes);
    if (locked) badged.add(k);
    return `<g class="wire st-${r.state}${S.sel.wire === k ? ' selected' : ''}${dirOf(r.txDevice, l.rxDev)}${wc ? ' colored' : ''}${locked ? ' wlocked' : ''}${extra}"${wc ? ` style="--wc:${wc}"` : ''} data-kind="wire" data-key="${esc(k)}"><path class="hit" d="${d}"/><path class="line" d="${d}"/>${opts.arrows ? `<path class="arrow" d="${arrows}"/>` : ''}${locked ? padlock(b.x - 22, b.y) : ''}</g>`;
  };
  const fBottom = focus ? Math.max(...objs().map((o) => objSize(o).h)) : 0;
  const around = (a, b, j) => {
    const y = (a.y + b.y) / 2 < fBottom / 2 ? -18 - j * 5 : fBottom + 18 + j * 5;
    return `M${a.x} ${a.y}H${a.x + 16 + j * 4}V${y}H${b.x - 16 - j * 4}V${b.y}H${b.x}`;
  };
  // separate wires: spread their vertical runs evenly so they don't sit on top of each other
  const drawSeparate = (g, extra = () => '') => {
    if (!g.length) return;
    g.sort((x, y) => x.a.y - y.a.y || x.b.y - y.b.y);
    const span = Math.max(0, Math.min(g.length * 5, Math.abs(g[0].b.x - g[0].a.x) - 60));
    // wires heading down turn in reverse order (and wires heading up in order), so parallel wires don't cross
    const down = g.reduce((s, l) => s + l.b.y - l.a.y, 0) > 0;
    g.forEach((l, j) => {
      const jj = down ? g.length - 1 - j : j;
      const stagger = g.length > 1 ? Math.round(-span / 2 + (span * jj) / (g.length - 1)) : 0;
      const d = focus && l.b.x - l.a.x <= 40 ? around(l.a, l.b, jj) : wirePath(l.a, l.b, stagger);
      w += wireEl(l, d, wireArrows(l.a, l.b, stagger), extra(l));
    });
  };
  for (const [pair, all] of groups) {
    for (const l of all) geom.set(l.k, { a: l.a, b: l.b });
    // a trunk is a contiguous run: output n -> input m, n+1 -> m+1, ... Anything out of sequence
    // (e.g. 4 -> 5 and 5 -> 4) is split off and drawn as its own wire so it stands out.
    const runs = seqRuns(all);
    const tx = all[0].r.txDevice, rx = all[0].rxDev;
    const trunked = runs.filter((g) => bundlesOn() && !focus && g.length >= opts.trunkMin && tx !== rx);
    const loose = runs.filter((g) => !trunked.includes(g));
    const odd = new Set(loose.filter((g) => g.length === 1).map((g) => g[0].k)); // wires that continue no sequence
    for (const g of trunked) {
      const id = `${pair}\u0001${g[0].rxNum}`;
      const first = g[0], last = g[g.length - 1];
      bundleMap.set(id, { tx, rx, keys: g.map((l) => l.k), txFrom: first.txNum, txTo: last.txNum, rxFrom: first.rxNum, rxTo: last.rxNum });
      const worst = g.reduce((s, l) => (STATE_RANK[l.r.state] > STATE_RANK[s] ? l.r.state : s), 'ok');
      const bad = g.filter((l) => l.r.state !== 'ok').length;
      const label = bad === g.length ? `${g.length} ⚠` : `${g.length}${bad ? ` · ${bad} ⚠` : ''}`;
      const title = `${g.length} wires: ${tx} outputs ${first.txNum}–${last.txNum} ➜ ${rx} inputs ${first.rxNum}–${last.rxNum}`;
      if (expanded.has(id)) {
        drawSeparate([...g]);
        const ys = g.map((l) => (l.a.y + l.b.y) / 2);
        badges += countBadge(Math.round((g[0].a.x + g[0].b.x) / 2), Math.min(...ys) - 14, `⇥ ${label}`, ` open${dirOf(tx, rx)}`, id, `${title}. Click to bundle them again.`);
        continue;
      }
      // bundle: fans into one trunk and out again
      const ys = (side) => g.map((l) => l[side].y);
      const spread = Math.max(Math.max(...ys('a')) - Math.min(...ys('a')), Math.max(...ys('b')) - Math.min(...ys('b')));
      const c = Math.max(30, Math.min(80, spread * 0.22));
      const mean = (side) => g.reduce((s, l) => s + l[side].y, 0) / g.length;
      const p = { x: g[0].a.x + 12 + c, y: Math.round(mean('a')) }, q = { x: g[0].b.x - 12 - c, y: Math.round(mean('b')) };
      const below = Math.max(g[0].to.y + objSize(g[0].to).h, g[0].ro.y + objSize(g[0].ro).h) + 40;
      const t = trunkPath(p, q, below);
      const tw = Math.min(3 + g.length * 0.55, 14);
      const wc = colorWires() ? deviceColor(tx) : null;
      trunks += `<g class="bundle st-${worst}${dirOf(tx, rx)}${wc ? ' colored' : ''}"${wc ? ` style="--wc:${wc}"` : ''} data-kind="bundle" data-bundle="${esc(id)}"><title>${esc(title)}. Click to show them separately.</title><path class="hit" d="${t.d}" style="stroke-width:${tw + 10}"/><path class="trunk" d="${t.d}" style="stroke-width:${tw}"/></g>`;
      badges += countBadge(t.mid.x, t.mid.y, label, ` st-${worst}${dirOf(tx, rx)}`, id, `${title}. Click to show them separately.`);
      // which channels the trunk carries, where it leaves the output side and where it reaches the inputs
      const ly = (y) => Math.round(y - tw / 2 - 4);
      badges += `<text class="brange${dirOf(tx, rx)}" x="${p.x + 4}" y="${ly(p.y)}">${esc(rangeText(chText(tx, 'tx', first.txNum), chText(tx, 'tx', last.txNum)))}</text>`
        + `<text class="brange end${dirOf(tx, rx)}" x="${q.x - 4}" y="${ly(q.y)}">${esc(rangeText(chText(rx, 'rx', first.rxNum), chText(rx, 'rx', last.rxNum)))}</text>`;
      for (const l of g) w += wireEl(l, fanOut(l.a, p, c) + fanIn(q, l.b, c), wireArrows(l.a, l.b, 0).split('Z')[0] + 'Z', ' fan');
      // a selected wire inside a bundle is also drawn along its whole route
      const sl = g.find((l) => l.k === S.sel.wire);
      if (sl) w += wireEl(sl, wirePath(sl.a, sl.b, 0), wireArrows(sl.a, sl.b, 0));
    }
    // wires out of sequence next to a trunk are drawn a little heavier, so they are easy to spot
    drawSeparate(loose.flat(), (l) => (trunked.length && odd.has(l.k) ? ' loose' : ''));
  }
  layers.wires.innerHTML = trunks + w + badges;
  layers.trace.innerHTML = ''; traceKey = ''; hotTx = null; layers.wires.classList.remove('tracing');

  // objects
  let s = '';
  for (const o of objs()) {
    const sel = S.sel.objects.has(o.id) ? ' selected' : '';
    if (o.type === 'text') {
      s += `<g class="obj textobj${sel}" data-kind="obj" data-id="${o.id}"><rect class="sel-box" x="${o.x - 4}" y="${o.y - 2}" width="${objSize(o).w + 8}" height="${objSize(o).h + 4}"/><text x="${o.x}" y="${o.y + (o.size || 16)}" style="font-size:${o.size || 16}px;fill:${o.color || 'var(--ink)'}">${esc(o.text)}</text></g>`;
      continue;
    }
    if (o.type !== 'device') continue;
    const W = blockW(o), nameLen = o.fw ? 26 : 12; // the expanded view's blocks are wider, with longer names
    const d = deviceInfo(o.device);
    const vis = visibleChans(o, d);
    const { h } = objSize(o);
    const status = !d.present ? 'missing' : !d.online ? 'offline' : d.error ? 'error' : 'online';
    const collapsed = o.show === 'used';
    const ck = d.online && opts.clockBadges ? clockOf(d) : null;
    const locked = isLocked(o.device);
    const dc = deviceColor(o.device);
    s += `<g class="obj device st-${status}${sel}${locked ? ' locked' : ''}${identifying.get(o.device) > Date.now() ? ' identify' : ''}${o.wires === 'labels' ? ' labels' : ''}" style="--dc:${dc}" data-kind="obj" data-id="${o.id}">
      <rect class="shadow" x="${o.x + 3}" y="${o.y + 4}" width="${W}" height="${h}" rx="5"/>
      <rect class="body" x="${o.x}" y="${o.y}" width="${W}" height="${h}" rx="5"/>
      ${locked ? `<g class="lock"><title>Locked: inputs can't be changed and the block can't move</title><text x="${o.x + W - 30}" y="${o.y + 17}" text-anchor="end">🔒</text></g>` : ''}
      <path class="head" d="M${o.x} ${o.y + HEAD}V${o.y + 5}a5 5 0 0 1 5 -5H${o.x + W - 5}a5 5 0 0 1 5 5V${o.y + HEAD}Z"/>
      <circle class="led" cx="${o.x + 14}" cy="${o.y + 13}" r="4"/>
      <text class="title" x="${o.x + 24}" y="${o.y + 17}">${esc(trunc(o.label || d.name, 24))}</text>
      <text class="sub" x="${o.x + 24}" y="${o.y + 30}">${esc(trunc(o.part ? `${o.part === 'tx' ? 'Outputs' : 'Inputs'} · ${o.label ? d.name : d.model || ''}` : `${d.model || ''}${o.label ? ' · ' + d.name : ''}`, ck ? 21 : 30))}</text>
      ${ck ? `<g class="clk ${ck.role === 'leader' ? 'lead' : 'follow'}"><title>${esc(ck.role === 'leader' ? `Clock leader${ck.preferred ? ' (preferred)' : ''}` : 'Clock follower')}</title><rect x="${o.x + W - 66}" y="${o.y + 22}" width="60" height="11" rx="5.5"/><text x="${o.x + W - 36}" y="${o.y + 30.5}" text-anchor="middle">${ck.role === 'leader' ? `${ck.preferred ? '★ ' : ''}LEADER` : 'FOLLOWER'}</text></g>` : ''}
      <text class="cnt" x="${o.x + W - (locked ? 46 : 26)}" y="${o.y + 17}" text-anchor="end">${o.part ? `${collapsed ? `${o.part === 'rx' ? vis.rx.length : vis.tx.length}/` : ''}${o.part === 'rx' ? `${d.rx.length} in` : `${d.tx.length} out`}` : collapsed ? `${vis.rx.length}/${d.rx.length}×${vis.tx.length}/${d.tx.length}` : `${d.rx.length}×${d.tx.length}`}</text>
      ${o.fw ? '' : `<g class="toggle" data-kind="toggle" data-id="${o.id}"><title>${collapsed ? 'Show all channels' : 'Show only connected channels'}</title><rect x="${o.x + W - 22}" y="${o.y + 5}" width="16" height="16" rx="3"/><text x="${o.x + W - 14}" y="${o.y + 17}" text-anchor="middle">${collapsed ? '▸' : '▾'}</text></g>`}
      ${o.part ? '' : `<line class="divider" x1="${o.x + W / 2}" y1="${o.y + HEAD + 3}" x2="${o.x + W / 2}" y2="${o.y + h - 3}"/>`}`;
    vis.rx.forEach((c, idx) => {
      const y = o.y + HEAD + PAD + idx * ROW + ROW / 2;
      const on = connectedRx.has(`${d.name}|${c.num}`) ? ' on' : '';
      const ps = selPins.has(`${o.id}|rx|${c.num}`) ? ' psel' : '';
      const tag = rxTags.get(`${d.name}|${c.num}`);
      if (idx % 2) s += `<rect class="stripe" x="${o.x + 1}" y="${y - ROW / 2}" width="${W - 2}" height="${ROW}"/>`;
      if (S.meters) s += `<rect class="meter" data-m="${esc(d.name)}|rx|${c.num}" x="${o.x + 2}" y="${y + ROW / 2 - 4}" width="0" height="3" rx="1"/><rect class="mpk" x="${o.x + 2}" y="${y + ROW / 2 - 4}" width="2" height="3" visibility="hidden"/>`;
      const rl = chLabel(d.name, 'rx', c.num);
      s += `<text class="ch rx${rl ? ' lbl' : ''}" x="${o.x + 12}" y="${y + 4}"><tspan class="num">${c.num}</tspan> ${esc(trunc(rl || c.name, nameLen))}</text>`;
      // a locked input whose wire isn't drawn with its padlock (labels, another page, or the lock is broken)
      const lk = S.design.wireLocks?.[rkey(d.name, c.num)];
      if (lk && !badged.has(rkey(d.name, c.num))) {
        const broken = lockBroken(rkey(d.name, c.num), routes);
        s += padlock(o.part ? o.x + W - 16 : o.x + W / 2 - 10, y, broken, broken ? `Locked to ${lk.txDevice} · ${lk.txChannel}, but that is not what feeds this input now. Right-click the input to restore or unlock.` : `Wire locked: ${lk.txDevice} · ${lk.txChannel}`);
      }
      if (tag) s += `<text class="tag st-${tag.state}"${tag.color ? ` style="fill:${tag.color}"` : ''} data-kind="tag" data-dev="${esc(tag.target)}" data-side="tx" x="${o.x - 12}" y="${y + 4}" text-anchor="end">${esc(trunc(tag.text, 34))} ▸</text>`;
      const fin = flagIn.get(`${d.name}|${c.num}`);
      if (fin) {
        const { k: fk, r: fr } = fin;
        s += flagEl({ side: 'rx', x: o.x, y, name: fin.name, state: fr.state, color: flagColor(txKey(fr.txDevice, fr.txChannel)), sel: S.sel.wire === fk,
          data: `data-key="${esc(fk)}" data-tx="${esc(txKey(fr.txDevice, fr.txChannel))}" data-dev="${esc(fr.txDevice)}"` }).html;
      }
      s += `<g class="pin rx${on}${ps}" data-kind="pin" data-id="${o.id}" data-side="rx" data-num="${c.num}"><rect class="phit" x="${o.x - 9}" y="${y - ROW / 2}" width="18" height="${ROW}"/><rect class="pdot" x="${o.x - 4}" y="${y - 4}" width="8" height="8"/></g>`;
    });
    vis.tx.forEach((c, idx) => {
      const y = o.y + HEAD + PAD + idx * ROW + ROW / 2;
      const on = connectedTx.has(`${d.name}|${c.num}`) ? ' on' : '';
      const ps = selPins.has(`${o.id}|tx|${c.num}`) ? ' psel' : '';
      const tags = txTags.get(`${d.name}|${c.num}`);
      if (idx % 2 && idx >= vis.rx.length) s += `<rect class="stripe" x="${o.x + 1}" y="${y - ROW / 2}" width="${W - 2}" height="${ROW}"/>`;
      if (S.meters) s += `<rect class="meter" data-m="${esc(d.name)}|tx|${c.num}" data-r="${o.x + W - 2}" x="${o.x + W - 2}" y="${y + ROW / 2 - 4}" width="0" height="3" rx="1"/><rect class="mpk" x="${o.x + W - 4}" y="${y + ROW / 2 - 4}" width="2" height="3" visibility="hidden"/>`;
      const tl = chLabel(d.name, 'tx', c.num);
      s += `<text class="ch tx${tl ? ' lbl' : ''}" x="${o.x + W - 12}" y="${y + 4}" text-anchor="end">${esc(trunc(tl || c.name, nameLen))} <tspan class="num">${c.num}</tspan></text>`;
      let tagX = o.x + W + 12;
      const fname = flagName(d.name, c.name);
      if (fname && !(o.fw && !flagOut.has(`${d.name}|${c.num}`))) { // expanded view: only flags that lead elsewhere
        const outs = flagOut.get(`${d.name}|${c.num}`) || [];
        const worst = outs.reduce((st, r) => (STATE_RANK[r.state] > STATE_RANK[st] ? r.state : st), 'ok');
        const f = flagEl({ side: 'tx', x: o.x + W, y, name: fname, count: outs.length, state: worst, color: flagColor(txKey(d.name, c.name)),
          data: `data-id="${o.id}" data-num="${c.num}" data-tx="${esc(txKey(d.name, c.name))}" data-dev="${esc(d.name)}"` });
        s += f.html; tagX += f.w;
      }
      // An output that also has a wire drawn: its label goes just above the wire instead of on it.
      if (tags) s += `<text class="tag tx-tag" data-kind="tag" data-dev="${esc(tags[0].target)}" data-side="rx" x="${tagX}" y="${lineTx.has(`${d.name}|${c.num}`) ? y - 3 : y + 4}"><title>${esc(tags.map((t) => t.text).join('\n'))}</title>▸ ${esc(trunc(tags[0].text, 30))}${tags.length > 1 ? ` +${tags.length - 1}` : ''}</text>`;
      s += `<g class="pin tx${on}${ps}" data-kind="pin" data-id="${o.id}" data-side="tx" data-num="${c.num}"><rect class="phit" x="${o.x + W - 9}" y="${y - ROW / 2}" width="18" height="${ROW}"/><rect class="pdot" x="${o.x + W - 4}" y="${y - 4}" width="8" height="8"/></g>`;
    });
    if (!vis.rx.length && !vis.tx.length) {
      const msg = !d.rx.length && !d.tx.length ? (d.present ? 'Reading channels…' : 'Not on network') : 'No connected channels — click ▸ to show all';
      s += `<text class="sub empty" x="${o.x + W / 2}" y="${o.y + HEAD + 18}" text-anchor="middle">${msg}</text>`;
    }
    s += `</g>`;
  }
  if (moving) {
    // Dragging blocks: the blocks already drawn slide to their new places instead of all being drawn
    // again (most of the canvas's elements are in the blocks); only the wires above are redrawn.
    for (const el of layers.objects.children) {
      const o = objById(el.dataset.id), at = drawnAt.get(el.dataset.id);
      const t = o && at && (o.x !== at.x || o.y !== at.y) ? `translate(${o.x - at.x} ${o.y - at.y})` : null;
      if (el.getAttribute('transform') !== t) { if (t) el.setAttribute('transform', t); else el.removeAttribute('transform'); }
    }
  } else {
    layers.objects.innerHTML = s;
    drawnAt.clear();
    for (const o of objs()) drawnAt.set(o.id, { x: o.x, y: o.y });
    applyMeters();
  }
  renderOverlay();
  usageCache = null;
  emit('canvas-rendered');
}

function renderOverlay() {
  let s = '';
  if (drag?.type === 'wire') {
    const a = drag.anchor, b = drag.cur;
    const [p, q] = drag.side === 'tx' ? [a, b] : [b, a];
    s += `<path class="rubber" d="${wirePath(p, q, 0)}"/>`;
    if (drag.fromPins.length > 1) s += `<text class="rubber-label" x="${b.x + 12}" y="${b.y - 8}">${drag.fromPins.length} channels</text>`;
  }
  if (drag?.type === 'marquee') {
    const x = Math.min(drag.start.x, drag.cur.x), y = Math.min(drag.start.y, drag.cur.y);
    s += `<rect class="marquee" x="${x}" y="${y}" width="${Math.abs(drag.cur.x - drag.start.x)}" height="${Math.abs(drag.cur.y - drag.start.y)}"/>`;
  }
  layers.overlay.innerHTML = s;
  layers.objects.querySelectorAll('.pin.target, .flag.target').forEach((p) => p.classList.remove('target'));
  if (hoverFlag) layers.objects.querySelectorAll('.flag').forEach((el) => { if (el.dataset.tx === hoverFlag) el.classList.add('target'); });
  if (hoverPin) {
    const el = layers.objects.querySelector(`.pin[data-id="${hoverPin.obj}"][data-side="${hoverPin.side}"][data-num="${hoverPin.num}"]`);
    el && el.classList.add('target');
  }
}

// ---------- interaction ----------
function hit(e) {
  const t = e.target.closest('[data-kind]');
  if (!t) return { kind: 'bg' };
  return { kind: t.dataset.kind, id: t.dataset.id, key: t.dataset.key, bundle: t.dataset.bundle, side: t.dataset.side, num: Number(t.dataset.num), el: t };
}

// ---------- touch: one finger works like the mouse (empty canvas pans), two fingers pinch-zoom ----------
const touches = new Map(); // pointerId -> {x, y}
let pinch = null;
function onPointerDown(e) {
  flushMove();
  if (e.pointerType === 'touch') {
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.size === 2) { // second finger: abandon whatever the first one started, begin pinch
      drag = null; hoverPin = null; renderOverlay();
      const [a, b] = [...touches.values()];
      const v = S.design.view;
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, k: v.k, vx: v.x, vy: v.y };
      return;
    }
    if (touches.size > 2) return;
  }
  onDown(e);
}
// Pointer moves are handled once per frame, using the latest one. A slow machine (a Raspberry Pi) can get
// moves faster than it redraws the canvas, and handling every one makes a drag lag further and further behind.
let moveEv = null, moveRaf = 0;
function onPointerMove(e) {
  if (e.pointerType === 'touch' && touches.has(e.pointerId)) touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  moveEv = e;
  if (!moveRaf) moveRaf = requestAnimationFrame(flushMove);
}
/** Handles the move waiting for the next frame now (before a press or release, so they see where the pointer is). */
function flushMove() {
  if (moveRaf) { cancelAnimationFrame(moveRaf); moveRaf = 0; }
  let e = moveEv; moveEv = null;
  if (!e) return;
  // the canvas may have been redrawn since: find what is under the pointer now
  if (e.target instanceof Node && !e.target.isConnected) {
    e = { pointerType: e.pointerType, pointerId: e.pointerId, clientX: e.clientX, clientY: e.clientY, target: document.elementFromPoint(e.clientX, e.clientY) || document.body };
  }
  handleMove(e);
}
function handleMove(e) {
  if (e.pointerType === 'touch' && touches.has(e.pointerId)) {
    if (pinch && touches.size >= 2) {
      const [a, b] = [...touches.values()];
      const r = svg.getBoundingClientRect(); const v = S.design.view;
      const k = Math.min(3, Math.max(0.15, pinch.k * Math.hypot(a.x - b.x, a.y - b.y) / pinch.d));
      const cx = (a.x + b.x) / 2 - r.left, cy = (a.y + b.y) / 2 - r.top;
      const ox = pinch.cx - r.left, oy = pinch.cy - r.top; // world point under the original pinch centre stays under the fingers
      v.k = k; v.x = cx - (ox - pinch.vx) * (k / pinch.k); v.y = cy - (oy - pinch.vy) * (k / pinch.k);
      world.setAttribute('transform', `translate(${v.x} ${v.y}) scale(${v.k})`);
      emit('view');
      return;
    }
  }
  onMove(e);
}
function onPointerUp(e) {
  flushMove();
  if (e.pointerType === 'touch') {
    touches.delete(e.pointerId);
    if (pinch) { if (touches.size < 2) { pinch = null; changed(); } return; }
  }
  if (e.type === 'pointercancel') { drag = null; hoverPin = null; hoverFlag = null; renderOverlay(); return; }
  onUp(e);
}

function onDown(e) {
  emit('hide-menu');
  const p = toWorld(e);
  if (e.button === 1 || (e.button === 0 && spaceDown)) {
    e.preventDefault();
    drag = { type: 'pan', sx: e.clientX, sy: e.clientY, vx: S.design.view.x, vy: S.design.view.y };
    return;
  }
  if (e.button !== 0) return;
  const h = hit(e);

  if (h.kind === 'pin') {
    const pin = { obj: h.id, side: h.side, num: h.num };
    if (e.shiftKey || e.ctrlKey) { togglePinSelection(pin, e.shiftKey); render(); emit('selection'); return; }
    const inSel = S.sel.pins.some((q) => q.obj === pin.obj && q.side === pin.side && q.num === pin.num);
    const fromPins = inSel ? S.sel.pins.filter((q) => q.obj === pin.obj && q.side === pin.side).sort((a, b) => a.num - b.num) : [pin];
    const o = objById(h.id);
    drag = { type: 'wire', side: h.side, pin, fromPins, anchor: pinPos(o, h.side, h.num), cur: p, moved: false };
    return;
  }
  if (h.kind === 'toggle') {
    const o = objById(h.id); checkpoint();
    o.show = o.show === 'used' ? 'all' : 'used';
    changed(); return;
  }
  if (h.kind === 'tag') { focusDevice(h.el.dataset.dev, h.el.dataset.side); return; }
  if (h.kind === 'flag') {
    if (h.side === 'tx') { // an output's flag: drag it onto inputs to connect them with the flag
      const pin = { obj: h.id, side: 'tx', num: h.num };
      drag = { type: 'wire', side: 'tx', pin, fromPins: [pin], anchor: pinPos(objById(h.id), 'tx', h.num), cur: p, moved: false, asFlag: true };
      return;
    }
    if (S.sel.wire === h.key && !S.sel.objects.size && !S.sel.pins.length) return; // already selected: keep the element, so a double-click reaches it
    S.sel.wire = h.key; S.sel.objects.clear(); S.sel.pins = [];
    render(); emit('selection'); return;
  }
  if (h.kind === 'resize') {
    const o = objById(h.id); checkpoint();
    drag = { type: 'resize', o, start: p, w: o.w, h: o.h };
    return;
  }
  if (h.kind === 'bundle') { hideInfo(); toggleBundle(h.bundle); return; }
  if (h.kind === 'wire') {
    S.sel.wire = h.key; S.sel.objects.clear(); S.sel.pins = [];
    render(); emit('selection'); return;
  }
  if (h.kind === 'obj') {
    const same = !e.shiftKey && !e.ctrlKey && S.sel.objects.has(h.id) && !S.sel.wire && !S.sel.pins.length;
    S.sel.wire = null;
    if (e.shiftKey || e.ctrlKey) {
      S.sel.objects.has(h.id) ? S.sel.objects.delete(h.id) : S.sel.objects.add(h.id);
    } else if (!S.sel.objects.has(h.id)) { S.sel.objects = new Set([h.id]); S.sel.pins = []; }
    // dragging a group also carries the objects inside it
    const moving = new Set(S.sel.objects);
    for (const id of S.sel.objects) {
      const g = objById(id);
      if (g?.type === 'group') S.design.objects.forEach((o) => { if (o.type !== 'group' && inside(o, g)) moving.add(o.id); });
    }
    // locked devices stay where they are (selecting them still works)
    drag = { type: 'move', start: p, items: focus ? [] : [...moving].map(objById).filter((o) => o && !objLocked(o)).map((o) => ({ o, x: o.x, y: o.y })), moved: false };
    if (same) return;
    render(); emit('selection'); return;
  }
  // background: a finger pans (a box-select would make the canvas impossible to move on a tablet)
  if (e.pointerType === 'touch') {
    S.sel.objects.clear(); S.sel.wire = null; S.sel.pins = [];
    drag = { type: 'pan', sx: e.clientX, sy: e.clientY, vx: S.design.view.x, vy: S.design.view.y };
    render(); emit('selection'); return;
  }
  if (!e.shiftKey) { S.sel.objects.clear(); S.sel.wire = null; S.sel.pins = []; }
  drag = { type: 'marquee', start: p, cur: p, additive: e.shiftKey, basePins: e.shiftKey ? [...S.sel.pins] : [] };
  render(); emit('selection');
}

function inside(o, g) {
  const s = objSize(o);
  return o.x >= g.x && o.y >= g.y && o.x + s.w <= g.x + g.w && o.y + s.h <= g.y + g.h;
}

function togglePinSelection(pin, range) {
  const same = (q) => q.obj === pin.obj && q.side === pin.side;
  const idx = S.sel.pins.findIndex((q) => same(q) && q.num === pin.num);
  if (range && S.sel.pins.length && S.sel.pins.every(same) && idx < 0) {
    // shift: extend range from the last picked pin on the same side
    const last = S.sel.pins[S.sel.pins.length - 1];
    const o = objById(pin.obj);
    const nums = visibleChans(o, deviceInfo(o.device))[pin.side].map((c) => c.num);
    const [a, b] = [nums.indexOf(last.num), nums.indexOf(pin.num)].sort((x, y) => x - y);
    for (let i = a; i <= b; i++) if (!S.sel.pins.some((q) => same(q) && q.num === nums[i])) S.sel.pins.push({ ...pin, num: nums[i] });
    return;
  }
  if (!S.sel.pins.every(same)) S.sel.pins = [];
  if (idx >= 0) S.sel.pins.splice(idx, 1); else S.sel.pins.push(pin);
  S.sel.objects.clear(); S.sel.wire = null;
}

function onMove(e) {
  if (!drag) {
    if (e.pointerType !== 'touch') hoverInfo(e);
    return;
  }
  hideInfo();
  const p = toWorld(e);
  if (drag.type === 'pan') {
    S.design.view.x = drag.vx + (e.clientX - drag.sx); S.design.view.y = drag.vy + (e.clientY - drag.sy);
    world.setAttribute('transform', `translate(${S.design.view.x} ${S.design.view.y}) scale(${S.design.view.k})`);
    emit('view');
    return;
  }
  if (drag.type === 'move') {
    const dx = p.x - drag.start.x, dy = p.y - drag.start.y;
    if (!drag.moved && Math.hypot(dx, dy) < 3) return;
    if (!drag.moved) { checkpoint(); drag.moved = true; }
    for (const it of drag.items) { it.o.x = snap(it.x + dx); it.o.y = snap(it.y + dy); }
    moveRender(); return;
  }
  if (drag.type === 'resize') {
    drag.o.w = Math.max(120, snap(drag.w + p.x - drag.start.x)); drag.o.h = Math.max(60, snap(drag.h + p.y - drag.start.y));
    render(); return;
  }
  if (drag.type === 'wire') {
    drag.cur = p; drag.moved = true;
    const under = document.elementFromPoint(e.clientX, e.clientY);
    const t = under?.closest('[data-kind="pin"]');
    hoverPin = t && t.dataset.side !== drag.side ? { obj: t.dataset.id, side: t.dataset.side, num: Number(t.dataset.num) } : null;
    const f = !hoverPin && drag.side === 'rx' ? under?.closest('[data-kind="flag"]') : null;
    hoverFlag = f ? f.dataset.tx : null;
    renderOverlay(); return;
  }
  if (drag.type === 'marquee') {
    drag.cur = p;
    // Tesira-style: a box drawn across a column of nodes selects those nodes (shown live)
    const pins = pinsInBox(drag);
    const pk = (q) => `${q.obj}|${q.side}|${q.num}`, base = new Set(drag.basePins.map(pk));
    const next = pins.length ? [...drag.basePins, ...pins.filter((q) => !base.has(pk(q)))] : drag.basePins;
    if (next.length !== S.sel.pins.length || pins.length) { S.sel.pins = next; render(); } else renderOverlay();
  }
}

/** Nodes whose square lies inside the marquee, unless the box also fully contains a device
 *  (then it is an object selection). Dragging one selected node wires that device side's selected nodes. */
function pinsInBox(d) {
  const x1 = Math.min(d.start.x, d.cur.x), y1 = Math.min(d.start.y, d.cur.y), x2 = Math.max(d.start.x, d.cur.x), y2 = Math.max(d.start.y, d.cur.y);
  if (x2 - x1 < 4 && y2 - y1 < 4) return [];
  const found = [];
  for (const o of objs()) {
    if (o.type !== 'device') continue;
    const s = objSize(o);
    if (o.x >= x1 && o.y >= y1 && o.x + s.w <= x2 && o.y + s.h <= y2) return [];
    const v = visibleChans(o, deviceInfo(o.device));
    for (const side of ['rx', 'tx']) {
      const px = o.x + (side === 'rx' ? 0 : blockW(o));
      if (px < x1 || px > x2) continue;
      v[side].forEach((c, i) => {
        const py = o.y + HEAD + PAD + i * ROW + ROW / 2;
        if (py >= y1 && py <= y2) found.push({ obj: o.id, side, num: c.num });
      });
    }
  }
  return found;
}

function onUp(e) {
  if (!drag) return;
  const d = drag; drag = null;
  if (d.type === 'wire') {
    const target = hoverPin, flagTx = hoverFlag; hoverPin = null; hoverFlag = null;
    if (target) connect(d.fromPins, target, d.asFlag);
    else if (flagTx) connectToFlag(d.fromPins.map((fp) => ({ dev: objById(fp.obj).device, num: fp.num })), flagTx);
    else if (!d.moved || Math.hypot(d.cur.x - d.anchor.x, d.cur.y - d.anchor.y) < 4) {
      // plain click on a pin = select it (if it is the selection already, keep the elements for a double-click)
      const p = S.sel.pins;
      if (p.length === 1 && p[0].obj === d.pin.obj && p[0].side === d.pin.side && p[0].num === d.pin.num && !S.sel.objects.size && !S.sel.wire) { renderOverlay(); return; }
      S.sel.pins = [d.pin]; S.sel.objects.clear(); S.sel.wire = null; emit('selection');
    }
    render(); return;
  }
  if (d.type === 'marquee') {
    const x1 = Math.min(d.start.x, d.cur.x), y1 = Math.min(d.start.y, d.cur.y), x2 = Math.max(d.start.x, d.cur.x), y2 = Math.max(d.start.y, d.cur.y);
    if (pinsInBox(d).length) { S.sel.objects.clear(); render(); emit('selection'); return; } // node selection, kept in S.sel.pins
    if (x2 - x1 > 4 || y2 - y1 > 4) {
      for (const o of objs()) {
        const s = objSize(o);
        if (o.x < x2 && o.x + s.w > x1 && o.y < y2 && o.y + s.h > y1 && !(o.type === 'group' && !(o.x >= x1 && o.y >= y1 && o.x + o.w <= x2 && o.y + o.h <= y2))) S.sel.objects.add(o.id);
      }
    }
    render(); emit('selection'); return;
  }
  if (d.type === 'move' || d.type === 'resize') { if (d.moved || d.type === 'resize') changed(); }
  if (d.type === 'pan') changed();
}

/** Wire one or many source nodes onto a target node and the nodes that follow it (as flags when asFlag).
 *  A wire drawn onto an input that showed a flag is a wire again. */
function connect(fromPins, target, asFlag = false) {
  const tObj = objById(target.obj);
  const tDev = deviceInfo(tObj.device);
  const fObj = objById(fromPins[0].obj);
  const fDev = deviceInfo(fObj.device);
  const tList = target.side === 'rx' ? tDev.rx : tDev.tx;
  const startIdx = tList.findIndex((c) => c.num === target.num);
  const changes = [];
  fromPins.forEach((fp, i) => {
    const tc = tList[startIdx + i];
    if (!tc) return;
    const [txDev, txNum, rxDev, rxNum] = fp.side === 'tx' ? [fDev, fp.num, tDev, tc.num] : [tDev, tc.num, fDev, fp.num];
    const txc = txDev.tx.find((c) => c.num === txNum);
    changes.push({ rxDevice: rxDev.name, rxChannel: rxNum, txDevice: txDev.name, txChannel: txc.name });
  });
  S.sel.pins = [];
  applyRoutes(changes, { also: asFlag ? flagRoutes : (ch) => unflagRoutes(ch.map((c) => rkey(c.rxDevice, c.rxChannel)), true) });
}

function onWheel(e) {
  e.preventDefault();
  const r = svg.getBoundingClientRect(); const v = S.design.view;
  if (opts.wheel === 'pan' && !e.ctrlKey && !e.metaKey) { // the wheel scrolls (Shift: sideways); Ctrl + wheel and pinch zoom
    const f = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? r.height : 1;
    const dx = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX, dy = e.shiftKey && !e.deltaX ? 0 : e.deltaY;
    v.x -= dx * f; v.y -= dy * f;
  } else {
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    const k = Math.min(3, Math.max(0.15, v.k * Math.exp(-e.deltaY * 0.0015)));
    v.x = mx - (mx - v.x) * (k / v.k); v.y = my - (my - v.y) * (k / v.k); v.k = k;
  }
  // Only the view moves while the wheel turns (the canvas is not redrawn for each step); the design
  // is saved and the panels updated once it stops.
  world.setAttribute('transform', `translate(${v.x} ${v.y}) scale(${v.k})`);
  emit('view');
  clearTimeout(wheelTimer); wheelTimer = setTimeout(changed, 250);
}
let wheelTimer = 0;

function onDbl(e) {
  const h = hit(e);
  if (h.kind === 'pin') { emit('edit-chlabel', { dev: objById(h.id).device, side: h.side, num: h.num }); return; }
  if (h.kind === 'flag') {
    if (h.side === 'rx') focusDevice(h.el.dataset.dev, 'tx');
    else emit('context-menu', { x: e.clientX, y: e.clientY, hit: h, world: toWorld(e) });
    return;
  }
  if (h.kind === 'obj') {
    const o = objById(h.id);
    if (o.type === 'text' || o.type === 'group' || o.type === 'device') emit('edit-label', o);
  }
}

function onContext(e) {
  e.preventDefault();
  drag = null; hoverPin = null; hoverFlag = null; hideInfo(); // long-press on touch screens opens the menu: drop the drag it started
  const h = hit(e); const p = toWorld(e);
  emit('context-menu', { x: e.clientX, y: e.clientY, hit: h, world: p });
}

function onDrop(e) {
  e.preventDefault();
  const name = e.dataTransfer.getData('text/x-device');
  const kind = e.dataTransfer.getData('text/x-annotation');
  closeFocus();
  const p = toWorld(e);
  if (name) addDevice(name, p.x, p.y);
  if (kind) addAnnotation(kind, p.x, p.y);
}

// ---------- commands used by the app shell ----------
export function addDevice(name, x, y) {
  closeFocus();
  if (deviceObj(name)) { const o = deviceObj(name); S.sel.objects = new Set([o.id]); centerOn(o); changed(); emit('selection'); return o; }
  checkpoint();
  if (x == null) { const c = viewCenter(); x = c.x - W / 2; y = c.y - 100; }
  const o = { id: uid(), type: 'device', device: name, x: snap(x), y: snap(y) };
  const elsewhere = placedDeviceNames().has(name);
  S.design.objects.push(o);
  // In offline mode, pull this device's current network routing into the design so nothing is lost.
  if (S.mode === 'offline' && !elsewhere) {
    const nd = netDevice(name);
    nd && nd.rx.forEach((c) => { if (c.txDevice && !S.design.routes[rkey(name, c.num)]) S.design.routes[rkey(name, c.num)] = { txDevice: c.txDevice, txChannel: c.txChannel }; });
  }
  // Options → New blocks show: connected channels only (a device with nothing connected yet shows them all).
  if (opts.newBlocks === 'used' && [...effectiveRoutes()].some(([k, r]) => splitKey(k)[0] === name || r.txDevice === name)) o.show = 'used';
  S.sel.objects = new Set([o.id]);
  changed(); emit('selection');
  return o;
}

// ---------- split devices ----------
/** Split a device's block in two: its outputs where the block was, its inputs in a block beside it. Both are the
 *  same device (same colour, same wiring) and can be moved, collapsed or shown as labels on their own. */
export function splitDevice(id) {
  closeFocus();
  const o = S.design.objects.find((x) => x.id === id);
  if (o?.type !== 'device' || o.part) return false;
  const d = deviceInfo(o.device);
  if (!d.rx.length || !d.tx.length) { toast(`${o.label || o.device} has only ${d.rx.length ? 'inputs' : 'outputs'}: nothing to split`, 'info'); return false; }
  if (objLocked(o)) { toast(`🔒 ${o.device} is locked: unlock it to split its block`, 'error'); return false; }
  checkpoint();
  o.part = 'tx';
  const rx = { ...o, id: uid(), part: 'rx', x: snap(o.x + W + 160) };
  rx.y = freeY(rx, o.y);
  S.design.objects.splice(S.design.objects.indexOf(o) + 1, 0, rx);
  S.sel.objects = new Set([o.id, rx.id]); S.sel.wire = null; S.sel.pins = [];
  changed(); emit('selection');
  return true;
}
/** Put a split device back in one block, where the clicked half is (the other half on this page goes). */
export function joinDevice(id) {
  closeFocus();
  const o = S.design.objects.find((x) => x.id === id);
  if (o?.type !== 'device' || !o.part) return false;
  if (objLocked(o)) { toast(`🔒 ${o.device} is locked: unlock it to join its blocks`, 'error'); return false; }
  checkpoint();
  const other = S.design.objects.find((x) => x !== o && x.type === 'device' && x.device === o.device);
  delete o.part;
  if (other) { S.design.objects = S.design.objects.filter((x) => x !== other); if (!o.label && other.label) o.label = other.label; }
  S.sel.objects = new Set([o.id]); S.sel.wire = null; S.sel.pins = [];
  changed(); emit('selection');
  return true;
}
/** The first y from `y` down where block o (at its x) doesn't overlap another block or text. */
function freeY(o, y) {
  const { w, h } = objSize(o);
  for (let i = 0; i < 500; i++) {
    const q = S.design.objects.find((q) => q !== o && q.type !== 'group' && (() => { const s = objSize(q); return q.x < o.x + w + 20 && o.x < q.x + s.w + 20 && q.y < y + h + 20 && y < q.y + s.h + 20; })());
    if (!q) break;
    y = snap(q.y + objSize(q).h + 40);
  }
  return y;
}

export function addAnnotation(kind, x, y) {
  closeFocus();
  checkpoint();
  if (x == null) { const c = viewCenter(); x = c.x; y = c.y; }
  const o = kind === 'group'
    ? { id: uid(), type: 'group', label: 'Group', x: snap(x), y: snap(y), w: 560, h: 360, color: '#6b8fb8' }
    : { id: uid(), type: 'text', text: 'Label', x: snap(x), y: snap(y), size: 18 };
  S.design.objects[kind === 'group' ? 'unshift' : 'push'](o);
  S.sel.objects = new Set([o.id]);
  changed(); emit('selection');
  if (kind === 'text') emit('edit-label', o);
}

export function deleteSelection() {
  if (S.sel.wire) {
    const [dev, num] = splitKey(S.sel.wire); S.sel.wire = null;
    applyRoutes([{ rxDevice: dev, rxChannel: num, txDevice: null, txChannel: null }]); return;
  }
  if (S.sel.pins.length) { disconnectPins(S.sel.pins); S.sel.pins = []; return; }
  if (!S.sel.objects.size) return;
  if (focus) { toast('Close the expanded view to remove blocks from the page'); return; }
  const keep = S.design.objects.filter((o) => S.sel.objects.has(o.id) && objLocked(o));
  if (keep.length) toast(`🔒 Locked, not removed: ${keep.map((o) => o.device).join(', ')}`, 'error');
  if (keep.length === S.sel.objects.size) return;
  checkpoint();
  S.design.objects = S.design.objects.filter((o) => !S.sel.objects.has(o.id) || objLocked(o));
  S.sel.objects.clear(); changed(); emit('selection');
}

export function disconnectPins(pins) {
  const changes = [];
  for (const p of pins) {
    const dev = deviceInfo(objById(p.obj).device);
    if (p.side === 'rx') { if (effectiveRoutes().has(rkey(dev.name, p.num))) changes.push({ rxDevice: dev.name, rxChannel: p.num, txDevice: null, txChannel: null }); }
    else {
      const name = dev.tx.find((c) => c.num === p.num)?.name;
      for (const [k, r] of effectiveRoutes()) if (r.txDevice === dev.name && r.txChannel === name) { const [d, n] = splitKey(k); changes.push({ rxDevice: d, rxChannel: n, txDevice: null, txChannel: null }); }
    }
  }
  if (!changes.length) { emit('toast', { msg: 'Nothing connected there', level: 'info' }); return; }
  applyRoutes(changes);
}

/** Receive-channel keys of the wires on these nodes: an input's own wire (or lock), every wire from an output. */
export function wireKeysOfPins(pins) {
  const keys = new Set(), routes = effectiveRoutes();
  for (const p of pins) {
    const dev = deviceInfo(objById(p.obj).device);
    if (p.side === 'rx') { const k = rkey(dev.name, p.num); if (routes.has(k) || S.design.wireLocks?.[k]) keys.add(k); continue; }
    const name = dev.tx.find((c) => c.num === p.num)?.name;
    for (const [k, r] of routes) if (r.txDevice === dev.name && r.txChannel === name) keys.add(k);
  }
  return [...keys];
}

export function disconnectDevice(name, side) {
  const d = deviceInfo(name);
  const o = deviceObj(name);
  disconnectPins((side === 'rx' ? d.rx : d.tx).map((c) => ({ obj: o.id, side, num: c.num })));
}

export function viewCenter() {
  const r = svg.getBoundingClientRect(); const v = S.design.view;
  return { x: (r.width / 2 - v.x) / v.k, y: (r.height / 2 - v.y) / v.k };
}

function centerOn(o) {
  const r = svg.getBoundingClientRect(); const v = S.design.view; const s = objSize(o);
  v.x = r.width / 2 - (o.x + s.w / 2) * v.k; v.y = r.height / 2 - (o.y + Math.min(s.h, 300) / 2) * v.k;
}

let fitPending = false;
export function zoomToFit() {
  if (focus) { fitFocus(); return; }
  if (!S.design.objects.length) { S.design.view = { x: 60, y: 40, k: 1 }; changed(); return; }
  const box = svg.getBoundingClientRect();
  if (!box.width || !box.height) { fitPending = true; return; }
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const o of S.design.objects) { const s = objSize(o); x1 = Math.min(x1, o.x - 180); y1 = Math.min(y1, o.y); x2 = Math.max(x2, o.x + s.w + 40); y2 = Math.max(y2, o.y + s.h); }
  const r = svg.getBoundingClientRect();
  const k = Math.min(1.5, Math.max(0.15, Math.min(r.width / (x2 - x1 + 80), r.height / (y2 - y1 + 80))));
  S.design.view = { k, x: (r.width - (x2 - x1) * k) / 2 - x1 * k, y: (r.height - (y2 - y1) * k) / 2 - y1 * k };
  changed(); emit('view');
}

export function zoomBy(f) {
  const r = svg.getBoundingClientRect(); const v = S.design.view;
  const k = Math.min(3, Math.max(0.15, v.k * f)); const mx = r.width / 2, my = r.height / 2;
  v.x = mx - (mx - v.x) * (k / v.k); v.y = my - (my - v.y) * (k / v.k); v.k = k;
  changed(); emit('view');
}

/** Arrange by role: output-only devices on the left, devices with inputs and outputs in the middle,
 *  input-only devices on the right. Each column runs from the fewest channels to the most. */
export function autoArrange() {
  closeFocus();
  const devs = S.design.objects.filter((o) => o.type === 'device');
  if (!devs.length) return;
  checkpoint();
  const pinned = devs.filter(objLocked).map((o) => [o, o.x, o.y]); // locked blocks keep their place
  const io = (o) => { const d = deviceInfo(o.device); return { rx: o.part === 'tx' ? 0 : d.rx.length, tx: o.part === 'rx' ? 0 : d.tx.length }; };
  const colOf = (o) => { const { rx, tx } = io(o); return rx && !tx ? 2 : tx && !rx ? 0 : 1; };
  const cols = [[], [], []];
  for (const o of devs) cols[colOf(o)].push(o);
  const size = (o) => { const { rx, tx } = io(o); return rx + tx; };
  let x = 0;
  for (const col of cols) {
    if (!col.length) continue;
    col.sort((a, b) => size(a) - size(b) || a.device.localeCompare(b.device));
    let y = 0;
    for (const o of col) { o.x = x; o.y = y; y += snap(objSize(o).h + 50); }
    x += W + 280;
  }
  pinned.forEach(([o, px, py]) => { o.x = px; o.y = py; });
  changed(); zoomToFit();
}

export function selectAll() { S.sel.objects = new Set(objs().map((o) => o.id)); S.sel.wire = null; S.sel.pins = []; render(); emit('selection'); }

/** Jump to a device: switch to the page it is on (if any), select it and center the view on it.
 *  With side ('rx'/'tx'), go to the block showing that side when the device is split. */
export function focusDevice(name, side) {
  closeFocus();
  if (side && pageOfDevice(name, side) < 0) side = undefined;
  const i = pageOfDevice(name, side);
  if (i < 0) { emit('toast', { msg: `${name} is not placed on any page`, level: 'info' }); return; }
  switchPage(i);
  const o = deviceObj(name, side);
  S.sel.objects = new Set([o.id]); S.sel.wire = null; S.sel.pins = [];
  centerOn(o); changed(); emit('selection'); emit('view');
}

// ---------- clipboard ----------
let clip = null;
export function copySelection() {
  const objs = S.design.objects.filter((o) => S.sel.objects.has(o.id));
  if (!objs.length) return 0;
  clip = JSON.parse(JSON.stringify(objs));
  try { localStorage.setItem('flowpatch.clipboard', JSON.stringify(clip)); } catch (_) {}
  return objs.length;
}
export function pasteClipboard(offset = 30) {
  closeFocus();
  let items = clip;
  if (!items) { try { items = JSON.parse(localStorage.getItem('flowpatch.clipboard') || 'null'); } catch (_) {} }
  if (!items || !items.length) return { pasted: 0, skipped: 0 };
  // A device can appear only once per page (or once as each half, when split); devices already here are skipped.
  const taken = (o) => S.design.objects.some((x) => x.type === 'device' && x.device === o.device && (!o.part || !x.part || x.part === o.part));
  const fresh = items.filter((o) => o.type !== 'device' || !taken(o));
  const skipped = items.length - fresh.length;
  if (!fresh.length) return { pasted: 0, skipped };
  checkpoint();
  const sameSpot = items.some((o) => S.design.objects.some((x) => x.x === o.x && x.y === o.y));
  const dx = sameSpot ? offset : 0;
  const ids = new Set();
  for (const o of fresh) {
    const n = cleanObject({ ...JSON.parse(JSON.stringify(o)), id: uid(), x: o.x + dx, y: o.y + dx });
    if (n) { S.design.objects.push(n); ids.add(n.id); }
  }
  clip = JSON.parse(JSON.stringify(items.map((o) => ({ ...o, x: o.x + dx, y: o.y + dx }))));
  S.sel.objects = ids; S.sel.wire = null; S.sel.pins = [];
  changed(); emit('selection');
  return { pasted: fresh.length, skipped };
}
export function duplicateSelection() { const n = copySelection(); return n ? pasteClipboard() : { pasted: 0, skipped: 0 }; }

// ---------- align / distribute ----------
export function alignSelection(how) {
  closeFocus();
  const objs = S.design.objects.filter((o) => S.sel.objects.has(o.id));
  if (objs.length < 2 || (how.startsWith('dist') && objs.length < 3)) return false;
  checkpoint();
  const pinned = objs.filter(objLocked).map((o) => [o, o.x, o.y]);
  const box = (o) => { const s = objSize(o); return { l: o.x, t: o.y, r: o.x + s.w, b: o.y + s.h, w: s.w, h: s.h }; };
  const bs = objs.map(box);
  const L = Math.min(...bs.map((b) => b.l)), R = Math.max(...bs.map((b) => b.r));
  const T = Math.min(...bs.map((b) => b.t)), B = Math.max(...bs.map((b) => b.b));
  objs.forEach((o, i) => {
    const b = bs[i];
    if (how === 'left') o.x = L;
    if (how === 'right') o.x = R - b.w;
    if (how === 'hcenter') o.x = snap((L + R) / 2 - b.w / 2);
    if (how === 'top') o.y = T;
    if (how === 'bottom') o.y = B - b.h;
    if (how === 'vcenter') o.y = snap((T + B) / 2 - b.h / 2);
  });
  if (how === 'dist-h' || how === 'dist-v') {
    const hz = how === 'dist-h';
    const order = objs.map((o, i) => ({ o, b: bs[i] })).sort((a, b) => (hz ? a.b.l - b.b.l : a.b.t - b.b.t));
    const total = order.reduce((s, x) => s + (hz ? x.b.w : x.b.h), 0);
    const gap = ((hz ? R - L : B - T) - total) / (order.length - 1);
    let pos = hz ? L : T;
    for (const x of order) { if (hz) x.o.x = snap(pos); else x.o.y = snap(pos); pos += (hz ? x.b.w : x.b.h) + gap; }
  }
  pinned.forEach(([o, x, y]) => { o.x = x; o.y = y; });
  changed();
  return true;
}

// ---------- export ----------
/** The current page as a standalone SVG document (styles inlined, fitted to content). */
export function pageSVG() {
  const root = document.documentElement, theme = root.dataset.theme;
  root.dataset.theme = 'light'; // exports and printouts are always light
  try { return buildSVG(); } finally { root.dataset.theme = theme; }
}
function buildSVG() {
  const prevSel = S.sel; S.sel = { objects: new Set(), wire: null, pins: [] };
  render();
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const o of S.design.objects) { const s = objSize(o); x1 = Math.min(x1, o.x - 230); y1 = Math.min(y1, o.y - 10); x2 = Math.max(x2, o.x + s.w + 230); y2 = Math.max(y2, o.y + s.h + 10); }
  if (!isFinite(x1)) { x1 = 0; y1 = 0; x2 = 400; y2 = 200; }
  const w = Math.ceil(x2 - x1), h = Math.ceil(y2 - y1);
  const css = [];
  for (const sh of document.styleSheets) { try { for (const r of sh.cssRules) css.push(r.cssText); } catch (_) {} }
  const vars = getComputedStyle(document.documentElement);
  const varNames = new Set(css.join('\n').match(/--[\w-]+/g) || []);
  const rootVars = [...varNames].map((n) => `${n}:${vars.getPropertyValue(n)}`).join(';');
  const inner = world.innerHTML.replace(/<g class="toggle"[\s\S]*?<\/g>/g, '')
    .replace(/<rect class="(meter|mpk)[^"]*"[^>]*\/?>(<\/rect>)?/g, '')
    .replace(/ data-[\w-]+="[^"]*"/g, '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ');
  const out = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="${NS}" class="canvas export" width="${w}" height="${h}" viewBox="${x1} ${y1} ${w} ${h}" style="${rootVars}">
<style><![CDATA[${css.join('\n').replace(/\]\]>/g, '')}]]></style>
<rect x="${x1}" y="${y1}" width="${w}" height="${h}" fill="${bgColor()}"/>
<text x="${x1 + 12}" y="${y1 + h - 10}" class="export-foot" style="font:11px sans-serif;fill:#888">${esc(S.design.name)} — ${esc(S.design.pages[S.design.page].name)} — ${new Date().toLocaleString()}</text>
${inner}
</svg>`;
  S.sel = prevSel; render();
  return out;
}
function bgColor() {
  for (let el = svg; el; el = el.parentElement) { const c = getComputedStyle(el).backgroundColor; if (c && c !== 'transparent' && !/rgba\(.*,\s*0\)$/.test(c)) return c; }
  return '#ffffff';
}

// ---------- hover card: what is going where ----------
let infoEl = null, infoKey = '', infoSize = { w: 0, h: 0 };
function hideInfo() { if (infoEl && !infoEl.hidden) { infoEl.hidden = true; infoKey = ''; } trace(null); if (layers) hotFlags(null); }
/** The flag (source tx key) a hovered flag or node belongs to. */
function flagOfHover(t) {
  if (!t) return null;
  if (t.dataset.kind === 'flag') return t.dataset.tx;
  if (t.dataset.kind !== 'pin') return null;
  const o = objById(t.dataset.id), num = Number(t.dataset.num);
  if (o?.type !== 'device') return null;
  if (t.dataset.side === 'tx') { const ch = deviceInfo(o.device).tx.find((c) => c.num === num)?.name; return ch && flagName(o.device, ch) ? txKey(o.device, ch) : null; }
  const k = rkey(o.device, num), r = effectiveRoutes().get(k);
  return isFlagRoute(k, r) ? txKey(r.txDevice, r.txChannel) : null;
}
// Trace: the full route of the hovered node's (or fanned wire's) wires, drawn on top while the rest fade.
let traceKey = '';
function trace(t) {
  if (!opts.trace) t = null;
  let keys = [];
  if (t?.dataset.kind === 'wire' && t.classList.contains('fan')) keys = [t.dataset.key];
  else if (t?.dataset.kind === 'pin') {
    const o = objById(t.dataset.id), num = Number(t.dataset.num);
    if (o?.type === 'device') {
      if (t.dataset.side === 'rx') keys = [rkey(o.device, num)];
      else { const raw = deviceInfo(o.device).tx.find((c) => c.num === num)?.name; for (const [k, r] of effectiveRoutes()) if (r.txDevice === o.device && r.txChannel === raw) keys.push(k); }
    }
  }
  keys = keys.filter((k) => geom.has(k));
  const key = keys.join('|');
  if (key === traceKey) return;
  traceKey = key;
  layers.wires.classList.toggle('tracing', keys.length > 0);
  const routes = effectiveRoutes();
  layers.trace.innerHTML = keys.map((k) => {
    const { a, b } = geom.get(k), r = routes.get(k);
    const wc = colorWires() && r ? deviceColor(r.txDevice) : null;
    return `<g class="wire trace st-${r?.state || 'ok'}${wc ? ' colored' : ''}"${wc ? ` style="--wc:${wc}"` : ''}><path class="line" d="${wirePath(a, b, 0)}"/>${opts.arrows ? `<path class="arrow" d="${wireArrows(a, b, 0)}"/>` : ''}</g>`;
  }).join('');
}
function hoverInfo(e) {
  const t = e.target.closest?.('[data-kind="wire"], [data-kind="pin"], [data-kind="tag"], [data-kind="bundle"], [data-kind="flag"]');
  trace(t && svg.contains(t) ? t : null);
  hotFlags(t && svg.contains(t) ? flagOfHover(t) : null);
  if (!t || !svg.contains(t)) { hideInfo(); return; }
  infoEl ||= Object.assign(document.createElement('div'), { className: 'wire-info', hidden: true });
  if (!infoEl.isConnected) document.body.append(infoEl);
  const key = t.dataset.kind === 'pin' ? `p|${t.dataset.id}|${t.dataset.side}|${t.dataset.num}` : t.dataset.kind === 'wire' ? `w|${t.dataset.key}` : t.dataset.kind === 'bundle' ? `b|${t.dataset.bundle}`
    : t.dataset.kind === 'flag' ? `f|${t.dataset.side}|${t.dataset.key || t.dataset.tx}` : `t|${t.dataset.dev}`;
  if (key !== infoKey || infoEl.hidden) {
    if (key !== infoKey) {
      infoKey = key;
      const html = infoHtml(t);
      if (!html) { hideInfo(); return; }
      infoEl.innerHTML = html;
    }
    infoEl.hidden = false;
    // measured only when the card changes: measuring makes the browser lay out the whole canvas first
    const r = infoEl.getBoundingClientRect(); infoSize = { w: r.width, h: r.height };
  }
  infoEl.style.left = `${Math.min(e.clientX + 16, innerWidth - infoSize.w - 8)}px`;
  infoEl.style.top = `${Math.min(e.clientY + 14, innerHeight - infoSize.h - 8)}px`;
}
const chName = (dev, side, num) => { const n = (deviceInfo(dev)[side] || []).find((c) => c.num === num)?.name || ''; const l = chLabel(dev, side, num); return l ? `${l} (${n})` : n; };
const stPill = (r) => `<span class="pill st-${r.state}">${esc(r.label || r.state)}</span>`;
function infoHtml(t) {
  const routes = effectiveRoutes();
  if (t.dataset.kind === 'wire') {
    const r = routes.get(t.dataset.key); if (!r) return '';
    const [dev, num] = splitKey(t.dataset.key);
    const txc = deviceInfo(r.txDevice).tx.find((c) => c.name === r.txChannel);
    return `<div class="wi-flow"><div class="wi-end"><small>FROM · output ${txc ? txc.num : ''}</small><b>${esc(r.txDevice)}</b>${esc(r.txChannel)}</div>
      <div class="wi-arrow">➜</div>
      <div class="wi-end"><small>TO · input ${num}</small><b>${esc(dev)}</b>${esc(chName(dev, 'rx', num))}</div></div>${stPill(r)}${S.design.wireLocks?.[t.dataset.key] && !lockBroken(t.dataset.key, routes) ? ' <span class="pill lockpill">🔒 Locked</span>' : ''}`;
  }
  if (t.dataset.kind === 'tag') return `<div class="wi-title">Click to go to <b>${esc(t.dataset.dev)}</b></div>`;
  if (t.dataset.kind === 'flag') {
    const tk = t.dataset.tx, [sd, sc] = splitTxKey(tk);
    const txc = deviceInfo(sd).tx.find((c) => c.name === sc);
    const dests = [...routes].filter(([k, r]) => isFlagRoute(k, r) && txKey(r.txDevice, r.txChannel) === tk).map(([k, r]) => [...splitKey(k), r]);
    const own = t.dataset.side === 'rx' ? routes.get(t.dataset.key) : null;
    const lk = own && S.design.wireLocks?.[t.dataset.key] && !lockBroken(t.dataset.key, routes);
    return `<div class="wi-title">⚑ Flag <b>${esc(flagName(sd, sc) || sc)}</b></div>
      <div class="wi-line">from <b>${esc(sd)}</b> · output ${txc ? txc.num : ''} ${esc(txc ? chName(sd, 'tx', txc.num) : sc)}</div>`
      + (own ? `<div class="wi-line">➜ input ${splitKey(t.dataset.key)[1]} on <b>${esc(splitKey(t.dataset.key)[0])}</b></div>${stPill(own)}${lk ? ' <span class="pill lockpill">🔒 Locked</span>' : ''}` : '')
      + (!own && dests.length ? `<div class="wi-line">➜ ${dests.length} input${dests.length > 1 ? 's' : ''}:</div><ul>${dests.slice(0, 8).map(([d, n, r]) => `<li><b>${esc(d)}</b> · ${n} ${esc(chName(d, 'rx', n))}${r.state !== 'ok' ? ` ${stPill(r)}` : ''}</li>`).join('')}${dests.length > 8 ? `<li class="muted">and ${dests.length - 8} more</li>` : ''}</ul>` : '')
      + (!own && !dests.length ? '<div class="wi-line muted">No inputs use this flag yet.</div>' : '')
      + `<div class="wi-line muted">${own ? `Double-click to go to ${esc(sd)}. ` + (dests.length > 1 ? `${dests.length} inputs share this flag. ` : '') : 'Drag from the flag to an input to connect it. '}Right-click for options.</div>`;
  }
  if (t.dataset.kind === 'bundle') {
    const b = bundleMap.get(t.dataset.bundle); if (!b) return '';
    const rows = b.keys.map((k) => { const r = routes.get(k), [, n] = splitKey(k); return r && `<li>${esc(r.txChannel)} ➜ ${n} ${esc(chName(b.rx, 'rx', n))}${r.state !== 'ok' ? ` ${stPill(r)}` : ''}</li>`; }).filter(Boolean);
    const bad = b.keys.filter((k) => routes.get(k)?.state !== 'ok').length;
    return `<div class="wi-flow"><div class="wi-end"><small>FROM</small><b>${esc(b.tx)}</b></div><div class="wi-arrow">➜</div><div class="wi-end"><small>TO</small><b>${esc(b.rx)}</b></div></div>
      <div class="wi-line"><b>${b.keys.length} wires</b>: outputs ${b.txFrom}–${b.txTo} ➜ inputs ${b.rxFrom}–${b.rxTo}${bad ? `, <span class="warn">${bad} with a problem</span>` : ', all connected'}</div>
      <ul>${rows.slice(0, 10).join('')}${rows.length > 10 ? `<li class="muted">and ${rows.length - 10} more</li>` : ''}</ul>
      <div class="wi-line muted">${expanded.has(t.dataset.bundle) ? 'Click to bundle them again' : 'Click to show them separately. Hover a node to trace one wire.'}</div>`;
  }
  const o = objById(t.dataset.id); if (!o) return '';
  const num = Number(t.dataset.num);
  if (t.dataset.side === 'rx') {
    const r = routes.get(rkey(o.device, num));
    const lk = S.design.wireLocks?.[rkey(o.device, num)];
    const lockLine = !lk ? '' : lockBroken(rkey(o.device, num), routes)
      ? `<div class="wi-line warn">🔒 Locked to <b>${esc(lk.txDevice)}</b> · ${esc(lk.txChannel)}, but ${r ? 'another source feeds it now' : 'it is not connected now'}. Right-click to restore or unlock.</div>`
      : '<div class="wi-line">🔒 Wire locked: unlock it to change or remove it</div>';
    return `<div class="wi-title">Input ${num} · <b>${esc(chName(o.device, 'rx', num))}</b> on ${esc(o.device)}</div>${levelLine(o.device, 'rx', num)}`
      + (r ? `<div class="wi-line">⬅ fed by <b>${esc(r.txDevice)}</b> · ${esc(r.txChannel)}</div>${stPill(r)}` : '<div class="wi-line muted">Not connected — drag an output here</div>') + lockLine;
  }
  const name = chName(o.device, 'tx', num);
  const raw = (deviceInfo(o.device).tx || []).find((c) => c.num === num)?.name;
  const dests = [...routes].filter(([, r]) => r.txDevice === o.device && r.txChannel === raw).map(([k]) => splitKey(k));
  return `<div class="wi-title">Output ${num} · <b>${esc(name)}</b> on ${esc(o.device)}</div>${levelLine(o.device, 'tx', num)}`
    + (dests.length ? `<div class="wi-line">➜ feeds ${dests.length} input${dests.length > 1 ? 's' : ''}:</div><ul>${dests.slice(0, 8).map(([d, n]) => `<li><b>${esc(d)}</b> · ${n} ${esc(chName(d, 'rx', n))}</li>`).join('')}${dests.length > 8 ? `<li class="muted">and ${dests.length - 8} more</li>` : ''}</ul>`
      : '<div class="wi-line muted">Not sent anywhere — drag to an input</div>');
}

// ---------- level meters ----------
// A bar behind each channel row: -60 dBFS (empty) to 0 dBFS (half the block), green / amber (> -18) / red (> -6).
// Levels arrive ~25 times a second; the bars are animated like a hardware meter between updates:
// instant rise, a smooth fall (24 dB/s) and a peak tick that holds for 1.5 s (set in Options; at least 3 s at clip), then falls.
const FLOOR = -60, FALL = 24, PEAK_FALL = 30;
const hold = (clip) => Math.max(opts.peakHold * 1000, clip ? 3000 : 0); // Options → Peak hold (at least 3 s at clip)
let lastMeters = {}, meterEls = [], raf = 0, lastT = 0;
const mstate = new Map(); // "dev|side|num" -> { t: latest dB|null, v: shown dB, p: peak dB, pAt }
export function setMeters(m) {
  lastMeters = m || {};
  if (!S.meters) { mstate.clear(); return; }
  const seen = new Set();
  for (const [dev, sides] of Object.entries(lastMeters)) {
    for (const side of ['tx', 'rx']) {
      for (const [num, db] of Object.entries(sides?.[side] || {})) {
        const k = `${dev}|${side}|${num}`; seen.add(k);
        const st = mstate.get(k);
        if (st) st.t = db; else mstate.set(k, { t: db, v: FLOOR, p: FLOOR, pAt: 0 });
      }
    }
  }
  for (const [k, st] of mstate) {
    if (seen.has(k)) continue;
    st.t = null;
    if (st.v <= FLOOR && st.p <= FLOOR) mstate.delete(k);
  }
  if (!raf) raf = requestAnimationFrame(meterFrame);
}
function meterFrame(now) {
  raf = 0;
  if (!S.meters) return;
  // at most 30 frames a second: each one repaints the canvas, which a Raspberry Pi feels at 60
  if (lastT && now - lastT < 30) { raf = requestAnimationFrame(meterFrame); return; }
  const dt = lastT ? Math.min(0.25, (now - lastT) / 1000) : 0;
  lastT = now;
  let busy = false;
  for (const st of mstate.values()) {
    const target = st.t == null ? FLOOR : Math.max(FLOOR, st.t);
    if (target >= st.v) st.v = target;
    else { st.v = Math.max(target, st.v - FALL * dt); busy = true; }
    if (st.v >= st.p) { st.p = st.v; st.pAt = now; }
    else {
      if (now - st.pAt > hold(st.p >= -0.5)) st.p = Math.max(st.v, st.p - PEAK_FALL * dt);
      busy = true;
    }
  }
  drawMeters();
  if (busy) raf = requestAnimationFrame(meterFrame); else lastT = 0;
}
// called after every render: the rects are new, so look them up once and draw them at once
function applyMeters() {
  meterEls = [];
  if (!S.meters) return;
  for (const bar of layers.objects.querySelectorAll('rect.meter')) {
    const tick = bar.nextElementSibling?.classList.contains('mpk') ? bar.nextElementSibling : null;
    meterEls.push({ bar, tick, key: bar.dataset.m, right: bar.dataset.r ? Number(bar.dataset.r) : null, left: Number(bar.getAttribute('x')), w: -1, pw: -2, cls: '', pcls: '' });
  }
  drawMeters();
}
const zone = (db) => (db >= -0.5 ? ' clip' : db > -6 ? ' hot' : db > -18 ? ' warm' : '');
function drawMeters() {
  const full = W / 2 - 4;
  const px = (db) => Math.round(Math.max(0, Math.min(1, (db - FLOOR) / -FLOOR)) * full * 2) / 2;
  for (const m of meterEls) {
    const st = mstate.get(m.key);
    const v = st ? st.v : FLOOR, p = st ? st.p : FLOOR;
    const w = px(v);
    if (w !== m.w) { m.w = w; m.bar.setAttribute('width', w); if (m.right != null) m.bar.setAttribute('x', m.right - w); }
    const cls = `meter${v <= FLOOR ? '' : zone(v).replace(' clip', ' hot')}`;
    if (cls !== m.cls) { m.cls = cls; m.bar.setAttribute('class', cls); }
    if (!m.tick) continue;
    const pw = !opts.peakHold || p <= FLOOR + 0.5 ? -1 : Math.max(2, px(p));
    if (pw !== m.pw) {
      m.pw = pw;
      if (pw < 0) m.tick.setAttribute('visibility', 'hidden');
      else { m.tick.removeAttribute('visibility'); m.tick.setAttribute('x', m.right != null ? m.right - pw : m.left + pw - 2); }
    }
    const pcls = `mpk${zone(p)}`;
    if (pcls !== m.pcls) { m.pcls = pcls; m.tick.setAttribute('class', pcls); }
  }
  refreshLevelCard();
}
// a pin's hover card shows the live reading (and how old it is, so it also ticks between updates)
function refreshLevelCard() {
  const lv = S.meters && infoEl && !infoEl.hidden && infoEl.querySelector('.wi-level');
  if (lv) lv.innerHTML = levelText(lv.dataset.dev, lv.dataset.side, lv.dataset.num);
}
setInterval(refreshLevelCard, 250);
function levelText(dev, side, num) {
  if (!lastMeters[dev]) return 'Level: <span class="muted">no meter data from this device</span>';
  const at = lastMeters[dev].at;
  const age = at ? ` <span class="muted">· ${Math.max(0, (Date.now() - at) / 1000).toFixed(1)} s ago</span>` : '';
  return levelReading(dev, side, num) + age;
}
function levelReading(dev, side, num) {
  const st = mstate.get(`${dev}|${side}|${num}`);
  if (!st || st.t == null) return `Level: <span class="muted">no signal</span>${st && st.p > FLOOR ? ` · peak ${st.p.toFixed(1)} dB` : ''}`;
  return `Level: <b>${st.t >= 0 ? 'CLIP 0' : st.t.toFixed(1)} dBFS</b> · peak ${st.p >= 0 ? 'CLIP' : `${st.p.toFixed(1)} dB`}`;
}
const levelLine = (dev, side, num) => (S.meters ? `<div class="wi-line wi-level" data-dev="${esc(dev)}" data-side="${side}" data-num="${num}">${levelText(dev, side, String(num))}</div>` : '');
export const meterOf = (dev, side, num) => lastMeters[dev]?.[side]?.[num];
