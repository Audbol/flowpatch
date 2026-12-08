'use strict';
// Minimal dependency-free mDNS / DNS-SD browser (RFC 6762 / 6763).
// Sends PTR queries for service types and collects PTR, SRV, TXT and A records.

const dgram = require('dgram');
const os = require('os');
const { EventEmitter } = require('events');

const MDNS_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;
const T = { A: 1, PTR: 12, TXT: 16, AAAA: 28, SRV: 33 };

function encodeName(name) {
  const parts = name.replace(/\.$/, '').split('.');
  const bufs = parts.map((p) => {
    const b = Buffer.from(p, 'utf8');
    return Buffer.concat([Buffer.from([b.length]), b]);
  });
  return Buffer.concat([...bufs, Buffer.from([0])]);
}

function buildQuery(names, unicastResponse) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(names.length, 4); // QDCOUNT
  const qs = names.map((n) => {
    const tail = Buffer.alloc(4);
    tail.writeUInt16BE(T.PTR, 0);
    tail.writeUInt16BE(unicastResponse ? 0x8001 : 0x0001, 2); // QU bit + class IN
    return Buffer.concat([encodeName(n), tail]);
  });
  return Buffer.concat([header, ...qs]);
}

function readName(buf, offset) {
  const labels = [];
  let jumped = false;
  let end = offset;
  let guard = 0;
  while (guard++ < 128) {
    if (offset >= buf.length) throw new Error('name overrun');
    const len = buf[offset];
    if (len === 0) { offset += 1; break; }
    if ((len & 0xc0) === 0xc0) {
      const ptr = ((len & 0x3f) << 8) | buf[offset + 1];
      if (!jumped) end = offset + 2;
      jumped = true;
      offset = ptr;
      continue;
    }
    labels.push(buf.toString('utf8', offset + 1, offset + 1 + len));
    offset += 1 + len;
  }
  return { name: labels.join('.'), next: jumped ? end : offset };
}

function parsePacket(buf) {
  if (buf.length < 12) return null;
  const flags = buf.readUInt16BE(2);
  const qd = buf.readUInt16BE(4);
  const counts = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10);
  let off = 12;
  for (let i = 0; i < qd; i++) { off = readName(buf, off).next + 4; }
  const records = [];
  for (let i = 0; i < counts; i++) {
    const n = readName(buf, off); off = n.next;
    const type = buf.readUInt16BE(off);
    const ttl = buf.readUInt32BE(off + 4);
    const rdlen = buf.readUInt16BE(off + 8);
    const rd = off + 10;
    const rec = { name: n.name, type, ttl };
    if (rd + rdlen > buf.length) break;
    try {
      if (type === T.PTR) rec.data = readName(buf, rd).name;
      else if (type === T.SRV) rec.data = { priority: buf.readUInt16BE(rd), weight: buf.readUInt16BE(rd + 2), port: buf.readUInt16BE(rd + 4), target: readName(buf, rd + 6).name };
      else if (type === T.A) rec.data = `${buf[rd]}.${buf[rd + 1]}.${buf[rd + 2]}.${buf[rd + 3]}`;
      else if (type === T.TXT) {
        const kv = {}; let p = rd;
        while (p < rd + rdlen) {
          const l = buf[p]; const s = buf.toString('utf8', p + 1, p + 1 + l); p += 1 + l;
          const eq = s.indexOf('='); if (eq > 0) kv[s.slice(0, eq)] = s.slice(eq + 1); else if (s) kv[s] = true;
        }
        rec.data = kv;
      }
    } catch (_) { rec.bad = true; /* malformed rdata: the record is dropped */ }
    if (!rec.bad && !(rec.data === undefined && [T.PTR, T.SRV, T.A, T.TXT].includes(type))) records.push(rec);
    off = rd + rdlen;
  }
  return { isResponse: !!(flags & 0x8000), records };
}

function ipv4Interfaces(only) {
  const out = [];
  for (const [ifname, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ ifname, address: a.address, netmask: a.netmask });
    }
  }
  return only ? out.filter((i) => i.address === only || i.ifname === only) : out;
}

/**
 * Browser emits 'record' for every resource record seen and 'error'.
 */
class MdnsBrowser extends EventEmitter {
  constructor({ iface } = {}) {
    super();
    this.iface = iface;
    this.sockets = [];
  }

  start() {
    const ifs = ipv4Interfaces(this.iface);
    // Passive listener on 5353 (shares the port with Bonjour if installed).
    const listener = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    listener.on('error', (e) => this.emit('warn', `mDNS listener: ${e.message}`));
    listener.on('message', (m, r) => this._onMessage(m, r));
    listener.bind(MDNS_PORT, () => {
      for (const i of ifs) {
        try { listener.addMembership(MDNS_ADDR, i.address); } catch (e) { this.emit('warn', `join ${i.address}: ${e.message}`); }
      }
      try { listener.setMulticastTTL(255); } catch (_) {}
    });
    this.sockets.push(listener);

    // One ephemeral sender per interface: replies to "legacy" queries come back unicast to it.
    for (const i of ifs) {
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      s.on('error', (e) => this.emit('warn', `mDNS sender ${i.address}: ${e.message}`));
      s.on('message', (m, r) => this._onMessage(m, r));
      s.bind(0, i.address, () => {
        try { s.setMulticastInterface(i.address); } catch (_) {}
        s.__ready = true;
      });
      this.sockets.push(s);
    }
    return this;
  }

  query(serviceTypes) {
    const pkt = buildQuery(serviceTypes, true);
    for (const s of this.sockets.slice(1)) {
      if (s.__ready) s.send(pkt, MDNS_PORT, MDNS_ADDR, () => {});
    }
  }

  _onMessage(msg, rinfo) {
    let p;
    try { p = parsePacket(msg); } catch (_) { return; }
    if (!p || !p.isResponse) return;
    for (const rec of p.records) {
      // a record a listener can't handle must not take the process down (packets come from anyone on the LAN)
      try { this.emit('record', rec, rinfo); } catch (e) { this.emit('warn', `mDNS record ${rec.name}: ${e.message}`); }
    }
  }

  stop() {
    for (const s of this.sockets) { try { s.close(); } catch (_) {} }
    this.sockets = [];
  }
}

module.exports = { MdnsBrowser, T, parsePacket, buildQuery, encodeName, ipv4Interfaces };
