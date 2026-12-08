'use strict';
// Builds dist/flowpatch-demo.html: the whole UI + the device simulator in ONE file, no server needed.
// The fake backend answers the same /api/* calls the real server does, so the UI code is unchanged.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const rd = (p) => fs.readFileSync(path.join(root, p), 'utf8');

// --- ES modules -> scoped blocks sharing a registry ---
function wrapModule(name, src) {
  const exported = [];
  src = src.replace(/^import\s*\{([^}]*)\}\s*from\s*'\.\/(\w+)\.js';\s*$/gm, (_, names, mod) => `const {${names}} = __M.${mod};`);
  src = src.replace(/^export\s+(async\s+function|function|const|let)\s+(\w+)/gm, (_, kw, id) => { exported.push(id); return `${kw} ${id}`; });
  src = src.replace(/^export\s*\{([^}]*)\};?\s*$/gm, (_, names) => { exported.push(...names.split(',').map((x) => x.trim()).filter(Boolean)); return ''; });
  return `/* ---- ${name}.js ---- */\n__M.${name} = {};\n{\n${src}\nObject.assign(__M.${name}, { ${exported.join(', ')} });\n}\n`;
}
const ui = ['state', 'canvas', 'matrix', 'app'].map((m) => wrapModule(m, rd(`public/${m}.js`))).join('\n');

// --- CommonJS sim driver in the browser ---
const cjs = (name, src) => `__C[${JSON.stringify(name)}] = function (module, exports, require) {\n${src}\n};`;
const tinyEvents = `
class EventEmitter { constructor(){ this._e = {}; } on(n,f){ (this._e[n] ||= []).push(f); return this; } emit(n,...a){ (this._e[n]||[]).forEach(f=>f(...a)); } }
module.exports = { EventEmitter };`;

const backend = `
const __C = {}, __cache = {};
function __require(n) {
  n = n.replace(/^\\.\\/(lib\\/)?/, '').replace(/\\.js$/, '');
  if (__cache[n]) return __cache[n].exports;
  const m = { exports: {} }; __cache[n] = m; __C[n](m, m.exports, __require); return m.exports;
}
${cjs('events', tinyEvents)}
${cjs('dante-protocol', rd('lib/dante-protocol.js'))}
${cjs('sim-driver', rd('lib/sim-driver.js'))}

(() => {
  // storage may be blocked in sandboxed frames
  try { localStorage.setItem('__t', '1'); localStorage.removeItem('__t'); }
  catch (_) { const mem = {}; Object.defineProperty(window, 'localStorage', { value: { getItem: (k) => (k in mem ? mem[k] : null), setItem: (k, v) => { mem[k] = String(v); }, removeItem: (k) => { delete mem[k]; } } }); }
  window.confirm = () => true; // dialogs are blocked in the hosted viewer; demo network only

  const listeners = new Set(); const logBuf = [];
  const send = (ev, data) => listeners.forEach((l) => l(ev, data));
  const log = (level, msg) => { const e = { t: Date.now(), level, msg }; logBuf.push(e); send('log', e); };
  let sim;
  const snapshot = () => ({ devices: sim.devices(), drivers: ['sim (browser demo)'], interfaces: [], readOnly: false, clockLeaders: sim.clockLeaders(), clockListening: true, t: Date.now() });
  const P = __require('dante-protocol');
  const { SimDriver } = __require('sim-driver');
  sim = new SimDriver({ log, lookup: (n) => sim.devices().find((d) => d.name === n) || null });
  let pend; sim.on('change', () => { clearTimeout(pend); pend = setTimeout(() => send('state', snapshot()), 30); });
  sim.start();

  async function route(b) {
    if (!sim.owns(b.rxDevice)) throw new Error('Receiver ' + b.rxDevice + ' not found');
    if (b.txDevice && b.txChannel) { await sim.subscribe(b.rxDevice, Number(b.rxChannel), b.txDevice, b.txChannel); log('info', 'Route ' + b.txChannel + '@' + b.txDevice + ' -> ' + b.rxDevice + ' rx ' + b.rxChannel); }
    else { await sim.unsubscribe(b.rxDevice, Number(b.rxChannel)); log('info', 'Cleared ' + b.rxDevice + ' rx ' + b.rxChannel); }
  }
  const api = {
    'GET /api/state': async () => snapshot(),
    'POST /api/route': async (b) => { await route(b); return { ok: true }; },
    'POST /api/apply': async (b) => { const results = []; for (const r of b.changes || []) { try { await route(r); results.push({ ...r, ok: true }); } catch (e) { results.push({ ...r, ok: false, error: e.message }); } } log('info', 'Sent ' + results.length + ' change(s)'); return { results }; },
    'POST /api/refresh': async () => { sim.refresh(); return { ok: true }; },
    'POST /api/rename-device': async (b) => { P.checkDeviceName(b.new); if (b.old !== b.new) { await sim.renameDevice(b.old, b.new); log('info', 'Renamed device ' + b.old + ' -> ' + b.new); } return { ok: true }; },
    'POST /api/rename-channel': async (b) => { P.checkChannelName(b.name); await sim.renameChannel(b.device, b.side, Number(b.num), b.name); log('info', 'Renamed ' + b.device + ' ' + b.side + ' ' + b.num + ' -> ' + b.name); return { ok: true }; },
    'GET /api/meters': async () => sim.meters(),
    'POST /api/clock-preferred': async (b) => { const r = await sim.setPreferredLeader(b.name, !!b.on); log('info', (b.on ? 'Set' : 'Cleared') + ' Preferred Leader on ' + b.name); return { ok: true, verified: !!r.verified }; },
    'POST /api/sim/online': async (b) => { sim.setOnline(b.name, !!b.online); return { ok: true }; },
    'POST /api/device-setting': async (b) => { await sim.deviceSetting(b.name, b.setting, Number(b.value)); log('info', b.setting + ' on ' + b.name + ' set to ' + b.value); return { ok: true, verified: true }; },
    'POST /api/device-action': async (b) => { await sim.deviceAction(b.name, b.action); return { ok: true }; },
    'POST /api/sim/signal': async (b) => { sim.setSignal(b.name, Array.isArray(b.channels) ? b.channels.map(Number) : null, b.type, b.level); return { ok: true }; },
  };
  const realFetch = window.fetch.bind(window);
  window.fetch = async (url, opt = {}) => {
    const p = new URL(url, location.href).pathname; const h = api[(opt.method || 'GET') + ' ' + p];
    if (!h) return realFetch(url, opt);
    try { const out = await h(opt.body ? JSON.parse(opt.body) : {}); return new Response(JSON.stringify(out), { status: 200 }); }
    catch (e) { return new Response(JSON.stringify({ error: e.message }), { status: 400 }); }
  };
  window.FlowPatchMeters = { subscribe(cb) { const t = setInterval(() => cb(sim.meters()), 40); return () => clearInterval(t); } };
  window.EventSource = class {
    constructor() {
      this._h = {}; this._f = (ev, data) => (this._h[ev] || []).forEach((f) => f({ data: JSON.stringify(data) }));
      listeners.add(this._f);
      setTimeout(() => { this.onopen && this.onopen(); this._f('state', snapshot()); this._f('logs', logBuf); }, 0);
    }
    addEventListener(ev, f) { (this._h[ev] ||= []).push(f); }
    close() { listeners.delete(this._f); }
  };
})();
`;

let html = rd('public/index.html');
html = html.replace('<link rel="stylesheet" href="style.css">', `<style>\n${rd('public/style.css')}\n</style>`);
html = html.replace('<title>FlowPatch — Dante routing designer</title>',
  '<title>FlowPatch — Dante routing designer</title>\n' +
  '<meta name="description" content="Try FlowPatch in your browser: Dante audio routing on a canvas, with simulated devices. Draw wires between devices, watch levels and clock roles, and plan changes offline.">\n' +
  '<meta property="og:title" content="FlowPatch demo: Dante audio routing on a canvas">\n' +
  '<meta property="og:description" content="Draw wires between devices, watch levels and clock roles, and plan changes offline. This demo runs in your browser with simulated devices only.">\n' +
  '<meta property="og:image" content="https://raw.githubusercontent.com/Audbol/flowpatch/main/docs/images/hero.png">\n' +
  '<meta name="claude:search" content="A browser demo of an object-and-wire audio network routing designer. Devices appear as blocks with input and output nodes; you drag wires between channels, switch to a routing matrix grid, or edit an offline design and send it to the simulated network. Similar to DSP design software canvases and Dante routing grids.">');
html = html.replace('<span class="conn" id="conn">', '<a class="conn demo-flag" href="https://github.com/Audbol/flowpatch/releases/latest" target="_blank" rel="noopener" title="Simulated devices only. Click to download FlowPatch for a real Dante network.">DEMO</a><span class="conn" id="conn">');
html = html.replace(/<script src="tauri-bridge\.js"><\/script>\s*/, '');
html = html.replace('<script type="module" src="app.js"></script>', () => `<script>\nconst __M = {};\n${backend}\n</script>\n<script>\n{\n${ui}\n}\n</script>`);
html = html.replace('</style>', '.demo-flag{background:#7b5cc4;color:#fff;font-weight:700;text-decoration:none}\n</style>');

fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
fs.writeFileSync(path.join(root, 'dist', 'flowpatch-demo.html'), html);
console.log('wrote dist/flowpatch-demo.html', (html.length / 1024).toFixed(0) + ' KB');
