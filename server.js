'use strict';
// FlowPatch - object & wire Dante routing controller.
// Usage: node server.js [--sim] [--no-dante] [--iface=<ip|name>] [--port=8740]

const http = require('http');
const fs = require('fs');
const path = require('path');
const net = require('net');
const { DanteDriver } = require('./lib/dante-driver');
const { SimDriver, AVB_READ_ONLY } = require('./lib/sim-driver');
const { ipv4Interfaces } = require('./lib/mdns');

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n, d) => { const a = argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.split('=').slice(1).join('=') : d; };

const PORT = Number(opt('port', process.env.PORT || 8740));
const HOST = opt('host', '127.0.0.1');
const PUBLIC = path.join(__dirname, 'public');
const READ_ONLY = flag('read-only');
// Extra host names the UI may be reached under (see allowedHost), e.g. --allow-host=flowpatch.example.com
const ALLOWED_HOSTS = opt('allow-host', '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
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
  for (const res of clients) {
    if (res.writableLength > 8e6) { clients.delete(res); res.destroy(); continue; } // a client that stopped reading
    res.write(msg);
  }
}
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 20000);

// ---------- commands ----------
async function doRoute({ rxDevice, rxChannel, txDevice, txChannel }) {
  writable();
  if (typeof rxDevice !== 'string' || !Number.isInteger(Number(rxChannel)) || Number(rxChannel) < 1) throw new Error('Bad routing change: rxDevice and rxChannel are required');
  if (!txDevice !== !txChannel) throw new Error(`Bad routing change for ${rxDevice} rx ${rxChannel}: give both txDevice and txChannel, or neither to clear`);
  // AVB connections are shown but not changed yet (the Node server only has the simulator's AVB devices).
  if (allDevices().some((d) => d.protocol === 'avb' && (d.name === rxDevice || d.name === txDevice))) throw new Error(AVB_READ_ONLY);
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
    if (b.side !== 'rx' && b.side !== 'tx') throw new Error('side must be rx or tx');
    if (!Number.isInteger(Number(b.num)) || Number(b.num) < 1) throw new Error('Bad channel number');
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

/** DNS rebinding guard: the Host must be an IP address, localhost, a one-word or local-network name (.local, .lan,
 *  .home.arpa, .internal) or a name given with --allow-host. A page on another site that rebinds its own name to
 *  this machine is refused. */
function allowedHost(req) {
  const h = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
  return !h || net.isIP(h) > 0 || h === 'localhost' || !h.includes('.') || /\.(local|lan|home\.arpa|internal)$/.test(h) || ALLOWED_HOSTS.includes(h);
}
/** Cross-site guard for commands: only this server's own pages may call them (browsers send Origin on cross-site
 *  requests; JSON must be declared, which a cross-site form or no-cors fetch cannot do without a preflight). */
function sameSite(req) {
  const o = req.headers.origin;
  if (o !== undefined) { try { if (new URL(o).host.toLowerCase() !== String(req.headers.host || '').toLowerCase()) return false; } catch (_) { return false; } }
  return /^application\/json\b/i.test(req.headers['content-type'] || '');
}

const server = http.createServer((req, res) => {
  try { handle(req, res); } catch (e) {
    if (!res.headersSent) { res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('bad request'); } else res.destroy();
  }
});
function handle(req, res) {
  if (!allowedHost(req)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end(`FlowPatch refuses requests for the host name "${req.headers.host}". If that is how you reach this computer, start FlowPatch with --allow-host=<name>.`);
  }
  const url = new URL(req.url, 'http://x');
  // Level meters, pushed about 25 times a second while a client has meters on (only when they changed)
  if (url.pathname === '/api/meters/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    let last = '', quiet = 0;
    const tick = setInterval(() => {
      if (res.writableLength > 1e6) return; // the client is not keeping up: skip frames rather than queue them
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
    if (req.method !== 'GET' && !sameSite(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Refused: commands are only accepted from FlowPatch itself' }));
    }
    const chunks = []; let size = 0;
    req.on('data', (c) => { chunks.push(c); size += c.length; if (size > 5e6) req.destroy(); });
    req.on('end', async () => {
      try {
        const body = Buffer.concat(chunks).toString('utf8'); // decode once: a character can be split across chunks
        const out = await handler(body ? JSON.parse(body) : {});
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }
  let rel;
  try { rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname); } catch (_) { res.writeHead(400); return res.end(); }
  const p = path.normalize(path.join(PUBLIC, rel));
  if (!p.startsWith(PUBLIC + path.sep) || rel.includes('\0')) { res.writeHead(403); return res.end(); }
  fs.readFile(p, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
}

server.listen(PORT, HOST, () => {
  log('info', `FlowPatch running at http://${HOST}:${PORT}  (drivers: ${drivers.map((d) => d.id).join(', ')})`);
});
process.on('SIGINT', () => { drivers.forEach((d) => d.stop()); process.exit(0); });
