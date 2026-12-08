'use strict';
// FlowPatch - object & wire Dante routing controller.
// Usage: node server.js [--sim] [--no-dante] [--iface=<ip|name>] [--port=8740]

const http = require('http');
const fs = require('fs');
const path = require('path');
const { DanteDriver } = require('./lib/dante-driver');
const { SimDriver } = require('./lib/sim-driver');
const { ipv4Interfaces } = require('./lib/mdns');

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n, d) => { const a = argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.split('=').slice(1).join('=') : d; };

const PORT = Number(opt('port', process.env.PORT || 8740));
const HOST = opt('host', '127.0.0.1');
const PUBLIC = path.join(__dirname, 'public');
const READ_ONLY = flag('read-only');
const { checkDeviceName, checkChannelName } = require('./lib/dante-protocol');
const writable = () => { if (READ_ONLY) throw new Error('Read-only mode is on: FlowPatch will not change the network.'); };

// ---------- event log ----------
const logBuf = [];
const clients = new Set();
function log(level, msg) {
  const e = { t: Date.now(), level, msg };
  logBuf.push(e); if (logBuf.length > 300) logBuf.shift();
  console.log(`[${level}] ${msg}`);
  broadcast('log', e);
}

// ---------- drivers ----------
const drivers = [];
const lookup = (name) => allDevices().find((d) => d.name === name) || null;
if (flag('sim')) drivers.push(new SimDriver({ log, lookup }));
if (!flag('no-dante')) drivers.push(new DanteDriver({ log, iface: opt('iface') }));
if (!drivers.length) { console.error('No drivers enabled.'); process.exit(1); }

function allDevices() { return drivers.flatMap((d) => d.devices()); }
function ownerOf(name) { return drivers.find((d) => d.owns(name)); }

let stateTimer = null;
function scheduleState() {
  if (stateTimer) return;
  stateTimer = setTimeout(() => { stateTimer = null; broadcast('state', snapshot()); }, 40);
}
function snapshot() {
  return { devices: allDevices(), drivers: drivers.map((d) => d.id), interfaces: ipv4Interfaces(), readOnly: READ_ONLY,
    clockLeaders: drivers.flatMap((d) => (d.clockLeaders ? d.clockLeaders() : [])), clockListening: drivers.some((d) => d.clockListening && d.clockListening()), t: Date.now() };
}
drivers.forEach((d) => { d.on('change', () => { scheduleState(); drivers.forEach((o) => o !== d && o._reresolve && o._reresolve()); }); d.start(); });

// ---------- SSE ----------
function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 20000);

// ---------- commands ----------
async function doRoute({ rxDevice, rxChannel, txDevice, txChannel }) {
  writable();
  const drv = ownerOf(rxDevice);
  if (!drv) throw new Error(`Receiver ${rxDevice} not found on network`);
  if (txDevice && txChannel) {
    await drv.subscribe(rxDevice, Number(rxChannel), txDevice, txChannel);
    log('info', `Route ${txChannel}@${txDevice} -> ${rxDevice} rx ${rxChannel}`);
  } else {
    await drv.unsubscribe(rxDevice, Number(rxChannel));
    log('info', `Cleared ${rxDevice} rx ${rxChannel}`);
  }
}

const routes = {
  'GET /api/state': async () => snapshot(),
  'GET /api/log': async () => logBuf,
  // level meters (dBFS per channel, null = silent); polled by the UI only while meters are shown
  'GET /api/meters': async () => Object.assign({}, ...drivers.map((d) => (d.meters ? d.meters() : {}))),
  'POST /api/route': async (b) => { await doRoute(b); return { ok: true }; },
  // Batch apply (Tesira-style "Send"): [{rxDevice, rxChannel, txDevice|null, txChannel|null}]
  'POST /api/apply': async (b) => {
    const results = [];
    for (const r of b.changes || []) {
      try { await doRoute(r); results.push({ ...r, ok: true }); } catch (e) { results.push({ ...r, ok: false, error: e.message }); log('error', e.message); }
    }
    log('info', `Sent design to network: ${results.filter((r) => r.ok).length}/${results.length} changes applied`);
    return { results };
  },
  'POST /api/refresh': async () => { drivers.forEach((d) => d.refresh && d.refresh()); return { ok: true }; },
  'POST /api/rename-device': async (b) => {
    writable(); checkDeviceName(b.new);
    if (b.old === b.new) return { ok: true };
    if (ownerOf(b.new)) throw new Error(`A device named ${b.new} is already on the network`);
    const drv = ownerOf(b.old); if (!drv) throw new Error(`${b.old} not found on network`);
    await drv.renameDevice(b.old, b.new); log('info', `Renamed device ${b.old} -> ${b.new}`); return { ok: true };
  },
  'POST /api/rename-channel': async (b) => {
    writable(); checkChannelName(b.name);
    const drv = ownerOf(b.device); if (!drv) throw new Error(`${b.device} not found on network`);
    await drv.renameChannel(b.device, b.side, Number(b.num), b.name); log('info', `Renamed ${b.device} ${b.side} ${b.num} -> ${b.name}`); return { ok: true };
  },
  // Dante "Preferred Leader": the clock election prefers devices with it set (lowest MAC among several)
  'POST /api/clock-preferred': async (b) => {
    writable();
    const drv = ownerOf(b.name); if (!drv) throw new Error(`${b.name} not found on network`);
    if (!drv.setPreferredLeader) throw new Error('This device type cannot change clock settings');
    const r = await drv.setPreferredLeader(b.name, !!b.on);
    log(r.verified ? 'info' : 'warn', `${b.on ? 'Set' : 'Cleared'} Preferred Leader on ${b.name}${r.verified ? '' : ' (sent, but the device did not confirm it)'}`);
    return { ok: true, verified: !!r.verified };
  },
  // Device settings and actions (experimental on real hardware: layouts from netaudio, read back over mDNS)
  'POST /api/device-setting': async (b) => {
    writable();
    const drv = ownerOf(b.name); if (!drv) throw new Error(`${b.name} not found on network`);
    if (!drv.deviceSetting) throw new Error('This device type cannot change settings');
    const r = await drv.deviceSetting(b.name, b.setting, Number(b.value));
    const what = { sampleRate: 'Sample rate', encoding: 'Encoding', latency: 'Latency' }[b.setting] || b.setting;
    const unit = { sampleRate: ' Hz', encoding: '-bit', latency: ' ms' }[b.setting] || '';
    log(r.verified ? 'info' : 'warn', `${what} on ${b.name} set to ${b.value}${unit}${r.verified ? '' : ' (sent, but the device has not reported the new value)'}`);
    return { ok: true, verified: !!r.verified };
  },
  'POST /api/device-action': async (b) => {
    if (b.action !== 'identify') writable(); // identify changes nothing, so read-only mode allows it
    const drv = ownerOf(b.name); if (!drv) throw new Error(`${b.name} not found on network`);
    if (!drv.deviceAction) throw new Error('This device type does not support that');
    await drv.deviceAction(b.name, b.action);
    log('info', b.action === 'reboot' ? `Reboot sent to ${b.name}` : `Identify sent to ${b.name}`);
    return { ok: true };
  },
  'POST /api/sim/online': async (b) => {
    const s = drivers.find((d) => d.id === 'sim'); if (!s) throw new Error('Simulator not enabled');
    s.setOnline(b.name, !!b.online); return { ok: true };
  },
  'POST /api/sim/signal': async (b) => {
    const s = drivers.find((d) => d.id === 'sim'); if (!s) throw new Error('Simulator not enabled');
    s.setSignal(b.name, Array.isArray(b.channels) ? b.channels.map(Number) : null, b.type, b.level); return { ok: true };
  },
};

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  // Level meters, pushed about 25 times a second while a client has meters on (only when they changed)
  if (url.pathname === '/api/meters/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    let last = '', quiet = 0;
    const tick = setInterval(() => {
      const s = JSON.stringify(Object.assign({}, ...drivers.map((d) => (d.meters ? d.meters() : {}))));
      if (s !== last) { last = s; quiet = 0; res.write(`event: meters\ndata: ${s}\n\n`); }
      else if (++quiet % 400 === 0) res.write(': ping\n\n');
    }, 40);
    req.on('close', () => clearInterval(tick));
    return;
  }
  if (url.pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`event: state\ndata: ${JSON.stringify(snapshot())}\n\n`);
    res.write(`event: logs\ndata: ${JSON.stringify(logBuf)}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  const handler = routes[`${req.method} ${url.pathname}`];
  if (handler) {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 5e6) req.destroy(); });
    req.on('end', async () => {
      try {
        const out = await handler(body ? JSON.parse(body) : {});
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }
  let p = path.normalize(path.join(PUBLIC, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname)));
  if (!p.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(p, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
});

server.listen(PORT, HOST, () => {
  log('info', `FlowPatch running at http://${HOST}:${PORT}  (drivers: ${drivers.map((d) => d.id).join(', ')})`);
});
process.on('SIGINT', () => { drivers.forEach((d) => d.stop()); process.exit(0); });
