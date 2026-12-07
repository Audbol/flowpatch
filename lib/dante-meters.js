'use strict';
// Passive Dante level meters ("signal presence"), received only: Patchbay sends nothing to get them.
// Devices that advertise per-channel signal presence put it in their heartbeat multicast
// (224.0.0.233, UDP 8708) as record type 0x8002. Layout from the open-source netaudio project
// (netaudio-core heartbeat.rs / signal_presence.rs); not yet verified on hardware here.
//
// Heartbeat packet: FF FE | total length u16 | ... header is 0x20 bytes, then records:
//   record: length u16 @0 (multiple of 4), type u16 @2
// Signal-presence record (type 0x8002): ext length @4 (=4), payload length @6, sequence @8, 0 @10,
//   tx count @12, tx first index @14, rx count @16, rx first index @18, level offset @20, 0 @22;
//   tx levels (1 byte each) at the level offset, rx levels right after.
// Level byte: 0 = clipping, 1..252 = -raw/2 dBFS, 253+ = muted / below the floor.

const dgram = require('dgram');
const GROUP = '224.0.0.233';
const PORT = 8708;
const STALE_MS = 2500;

const u16 = (b, o) => (o + 2 <= b.length ? b.readUInt16BE(o) : null);

/** raw byte -> dBFS, or null for silence/muted */
function levelDb(raw) { return raw === 0 ? 0 : raw <= 252 ? -raw / 2 : null; }

/** -> [{ tx: Map(num -> dB|null), rx: Map(num -> dB|null) }] or null when it is not a heartbeat */
function parseSignalPresence(b) {
  if (b.length < 0x20 || u16(b, 0) !== 0xfffe || u16(b, 2) !== b.length) return null;
  const out = [];
  for (let off = 0x20; off + 4 <= b.length;) {
    const len = u16(b, off), type = u16(b, off + 2);
    if (!len || len < 4 || len % 4 || off + len > b.length) break;
    if (type === 0x8002) {
      const r = b.subarray(off, off + len);
      const ext = u16(r, 4), pay = u16(r, 6);
      const ok = ext === 4 && pay % 4 === 0 && 8 + ext + pay === len && u16(r, 10) === 0 && u16(r, 22) === 0;
      const txN = u16(r, 12), txFirst = u16(r, 14), rxN = u16(r, 16), rxFirst = u16(r, 18), lv = u16(r, 20);
      if (ok && lv >= 0x18 && lv + txN + rxN <= len) {
        const tx = new Map(), rx = new Map();
        for (let i = 0; i < txN; i++) tx.set(txFirst + i + 1, levelDb(r[lv + i]));
        for (let i = 0; i < rxN; i++) rx.set(rxFirst + i + 1, levelDb(r[lv + txN + i]));
        out.push({ tx, rx });
      }
    }
    off += len;
  }
  return out;
}

class MeterListener {
  constructor({ ifaces = [], log = () => {} } = {}) {
    this.levels = new Map(); // ip -> { tx: Map, rx: Map, at }
    this.sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.sock.on('error', (e) => log('warn', `meters (UDP ${PORT}): ${e.message}`));
    this.sock.on('message', (b, r) => {
      const recs = parseSignalPresence(b);
      if (!recs || !recs.length) return;
      const cur = this.levels.get(r.address) || { tx: new Map(), rx: new Map() };
      for (const rec of recs) { rec.tx.forEach((v, k) => cur.tx.set(k, v)); rec.rx.forEach((v, k) => cur.rx.set(k, v)); }
      cur.at = Date.now();
      this.levels.set(r.address, cur);
    });
    this.sock.bind(PORT, () => { for (const i of ifaces) { try { this.sock.addMembership(GROUP, i.address); } catch (_) {} } });
  }
  /** ip -> { tx: {num: dB|null}, rx: {...} } for devices heard recently */
  of(ip) {
    const m = this.levels.get(ip);
    if (!m || Date.now() - m.at > STALE_MS) return null;
    return { tx: Object.fromEntries(m.tx), rx: Object.fromEntries(m.rx) };
  }
  close() { try { this.sock.close(); } catch (_) {} }
}

module.exports = { parseSignalPresence, levelDb, MeterListener };
