'use strict';
// Passive PTP (IEEE 1588) listener used to show who is the Dante clock leader.
// Dante elects its leader with PTPv1 on 224.0.1.129 (ports 319/320); AES67 devices also run PTPv2.
// The leader multicasts Sync (v1) or Announce/Sync (v2); followers multicast Delay_Req.
// SignalFlow only listens and never sends PTP. The v1 Sync layout was verified on a real device.

const dgram = require('dgram');
const PTP_GROUP = '224.0.1.129';
const LEADER_TTL = 6000;
const FOLLOWER_TTL = 90000;

const hexId = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join(':');
const cstr = (b) => b.toString('latin1').replace(/\0+$/, '').replace(/\0.*$/, '');

/** -> { version, kind: 'lead'|'follow'|'other', domain, clockId, grandmaster, preferred, stratum, priority1, syncIntervalMs } | null */
function parse(b) {
  if (b.length >= 36 && b[0] === 0 && b[1] === 1) {
    const control = b[32];
    const m = { version: 1, kind: control === 0 ? 'lead' : control === 1 ? 'follow' : 'other', domain: cstr(b.slice(4, 20)), clockId: hexId(b.slice(22, 28)), grandmaster: null, preferred: false, stratum: null, priority1: null, syncIntervalMs: null };
    if (control === 0 && b.length >= 124) {
      m.grandmaster = hexId(b.slice(54, 60));
      m.stratum = b[67];
      m.preferred = b[77] !== 0;
      m.syncIntervalMs = 2 ** b.readInt8(83) * 1000;
    }
    return m;
  }
  if (b.length >= 34 && (b[1] & 0x0f) === 2) {
    const t = b[0] & 0x0f;
    const m = { version: 2, kind: t === 0x0 || t === 0xb ? 'lead' : t === 0x1 ? 'follow' : 'other', domain: String(b[4]), clockId: hexId(b.slice(20, 28)), grandmaster: null, preferred: false, stratum: null, priority1: null, syncIntervalMs: null };
    if (t === 0xb && b.length >= 64) { m.priority1 = b[47]; m.grandmaster = hexId(b.slice(53, 61)); }
    if (t === 0x0) m.syncIntervalMs = 2 ** b.readInt8(33) * 1000;
    return m;
  }
  return null;
}

class Tracker {
  constructor() { this.seen = new Map(); } // "ip|version" -> state

  note(ip, m) {
    const k = `${ip}|${m.version}`;
    const s = this.seen.get(k) || { ip, version: m.version };
    const now = Date.now();
    Object.assign(s, { lastAny: now, domain: m.domain, clockId: m.clockId });
    if (m.kind === 'lead') {
      s.lastLead = now;
      if (m.grandmaster) s.grandmaster = m.grandmaster;
      if (m.stratum != null) { s.stratum = m.stratum; s.preferred = m.preferred; }
      if (m.priority1 != null) s.priority1 = m.priority1;
      if (m.syncIntervalMs != null) s.syncIntervalMs = m.syncIntervalMs;
    } else if (m.kind === 'follow') s.lastFollow = now;
    this.seen.set(k, s);
  }

  static infoOf(s) {
    const now = Date.now();
    const role = s.lastLead && now - s.lastLead < LEADER_TTL ? 'leader' : s.lastFollow && now - s.lastFollow < FOLLOWER_TTL ? 'follower' : null;
    if (!role) return null;
    return { role, ptpVersion: s.version, domain: s.domain, clockId: s.clockId, grandmaster: s.grandmaster || null, preferred: !!s.preferred, stratum: s.stratum ?? null, priority1: s.priority1 ?? null, syncIntervalMs: s.syncIntervalMs ?? null, lastHeardMs: s.lastAny };
  }

  info(ip) { return [1, 2].map((v) => this.seen.get(`${ip}|${v}`)).filter(Boolean).map(Tracker.infoOf).filter(Boolean); }

  leaders() {
    return [...this.seen.values()].map((s) => ({ ip: s.ip, info: Tracker.infoOf(s) })).filter((x) => x.info && x.info.role === 'leader')
      .sort((a, b) => a.info.ptpVersion - b.info.ptpVersion || a.ip.localeCompare(b.ip));
  }
}

/** Listen on 319 and 320 on the given interfaces. onChange fires when a sender's role changes. */
function listen(ifaces, tracker, { onChange, onWarn }) {
  const sockets = [];
  const roles = new Map();
  let ok = 0;
  for (const port of [319, 320]) {
    const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    s.on('error', (e) => onWarn(`clock (PTP) port ${port}: ${e.message}${e.code === 'EACCES' && process.platform === 'linux' ? ' - on Linux, ports below 1024 need permission: run `sudo setcap cap_net_bind_service=+ep "$(readlink -f "$(command -v node)")"` once, or run as root' : ''}`));
    s.on('message', (b, r) => {
      const m = parse(b);
      if (!m) return;
      tracker.note(r.address, m);
      if (m.kind !== 'other' && roles.get(r.address) !== m.kind) { roles.set(r.address, m.kind); onChange(); }
    });
    s.bind(port, () => {
      let joined = 0;
      for (const i of ifaces) { try { s.addMembership(PTP_GROUP, i.address); joined++; } catch (_) {} }
      if (joined) ok++;
      else onWarn(`clock (PTP) port ${port}: could not join ${PTP_GROUP}`);
    });
    sockets.push(s);
  }
  const timer = setInterval(onChange, 5000); // roles expire with time
  return { sockets, get listening() { return ok > 0; }, close() { clearInterval(timer); sockets.forEach((s) => { try { s.close(); } catch (_) {} }); } };
}

module.exports = { parse, Tracker, listen, PTP_GROUP };
