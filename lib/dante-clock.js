'use strict';
// Dante clock settings ("Preferred Leader") over the settings channel, UDP 8700.
// Layout follows the open-source netaudio project (chris-ritsen/network-audio-controller, netaudio-core
// commands/clock.rs and responses/clock.rs). It has NOT yet been verified against a device here,
// so every change is read back, and the UI marks the feature experimental.
//
// Packet:  FF FF | total length u16 | message id u16 | 00 00 | host MAC (6) | 00 00 | "Audinate" | record
// Request record (opcode 0x0021): [0]=profile u16, [2]=0x0021, [4]=100 u32, [8]=field mask u16,
//   [12]=preferred leader (1/0, used when mask bit 0x0002 is set). An empty mask asks for the status.
// Status reply (opcode 0x0020), record = packet[24..]: [0]=revision, [14]=preferred (0/1), [15]=stratum,
//   extension (revision >= 0x0400) at the offset stored in record[0x2e]: capabilities u16, flags u16 at +10.

const dgram = require('dgram');

const SETTINGS_PORT = 8700;
const INFO_GROUP = '224.0.0.231';
const INFO_PORT = 8702;
const MAGIC = Buffer.from('Audinate', 'latin1');

function buildClockControl(profile, msgId, preferred, mac = Buffer.alloc(6)) {
  const rec = Buffer.alloc(profile === 0x073a ? 68 : 40);
  rec.writeUInt16BE(profile, 0);
  rec.writeUInt16BE(0x0021, 2);
  rec.writeUInt32BE(100, 4);
  if (preferred !== undefined) { rec.writeUInt16BE(0x0002, 8); rec[12] = preferred ? 1 : 0; }
  const body = Buffer.concat([Buffer.alloc(2), mac, Buffer.alloc(2), MAGIC, rec]);
  const head = Buffer.alloc(6);
  head.writeUInt16BE(0xffff, 0); head.writeUInt16BE(6 + body.length, 2); head.writeUInt16BE(msgId & 0xffff, 4);
  return Buffer.concat([head, body]);
}

/** -> { revision, preferred: true|false|null, stratum, capabilities, flags, canPrefer, preferLocked } | null */
function parseClockStatus(b) {
  if (b.length < 40 || b.readUInt16BE(0) !== 0xffff || b.readUInt16BE(2) !== b.length) return null;
  if (!b.subarray(16, 24).equals(MAGIC) || b.readUInt16BE(26) !== 0x0020) return null;
  const r = b.subarray(24);
  const rev = r.readUInt16BE(0);
  const s = { revision: rev, preferred: r[14] === 1 ? true : r[14] === 0 ? false : null, stratum: r[15], capabilities: null, flags: null, canPrefer: true, preferLocked: false };
  if (rev >= 0x0400 && rev !== 0x0100 && r.length >= 0x30) {
    const ext = r.readUInt16BE(0x2e);
    if (ext && r.length >= ext + 12) {
      s.capabilities = r.readUInt16BE(ext);
      s.flags = r.readUInt16BE(ext + 10);
      s.canPrefer = (s.capabilities & 0x0120) === 0;
      s.preferLocked = rev >= 0x072e && (s.flags & 0x1000) !== 0;
    }
  }
  return s;
}

const profileFor = (st) => (st && st.revision >= 0x073a ? 0x073a : 0x0734);

class ClockSettings {
  constructor({ ifaces = [], log = () => {}, onStatus = () => {} } = {}) {
    this.log = log; this.onStatus = onStatus;
    this.status = new Map(); // ip -> { ...status, at }
    this.waiters = [];
    this.msgId = 1 + Math.floor(Math.random() * 0x7fff);
    this.sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.sock.on('message', (b, r) => this._onMessage(b, r));
    this.sock.on('error', (e) => log('warn', `clock settings socket: ${e.message}`));
    this.sock.bind(0);
    // devices may also announce clock status on the Dante info group
    this.info = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.info.on('message', (b, r) => this._onMessage(b, r));
    this.info.on('error', () => {});
    this.info.bind(INFO_PORT, () => { for (const i of ifaces) { try { this.info.addMembership(INFO_GROUP, i.address); } catch (_) {} } });
  }

  close() { for (const s of [this.sock, this.info]) { try { s.close(); } catch (_) {} } }

  _onMessage(b, r) {
    const st = parseClockStatus(b);
    if (!st) return;
    const prev = this.status.get(r.address);
    this.status.set(r.address, { ...st, at: Date.now() });
    this.waiters = this.waiters.filter((w) => { if (w.ip === r.address) { w.resolve(st); return false; } return true; });
    if (!prev || prev.preferred !== st.preferred) this.onStatus(r.address);
  }

  _send(ip, pkt) { return new Promise((res, rej) => this.sock.send(pkt, SETTINGS_PORT, ip, (e) => (e ? rej(e) : res()))); }
  _next() { this.msgId = (this.msgId % 0xfffe) + 1; return this.msgId; }

  /** Ask a device for its clock status. Resolves null when it does not answer. */
  async query(ip, timeout = 700) {
    for (let n = 0; n < 2; n++) {
      const got = new Promise((resolve) => {
        const w = { ip, resolve };
        this.waiters.push(w);
        setTimeout(() => { this.waiters = this.waiters.filter((x) => x !== w); resolve(null); }, timeout);
      });
      await this._send(ip, buildClockControl(profileFor(this.status.get(ip)), this._next()));
      const st = await got;
      if (st) return st;
    }
    return null;
  }

  /** Set or clear Preferred Leader; returns { verified, status }. Throws if the device refuses up front. */
  async setPreferred(ip, on) {
    const before = await this.query(ip);
    if (before && !before.canPrefer) throw new Error('this device cannot be a preferred leader');
    if (before && before.preferLocked) throw new Error('Preferred Leader is locked on this device');
    const profiles = before ? [profileFor(before)] : [0x0734, 0x073a];
    for (const p of [...new Set([...profiles, 0x0734, 0x073a])]) {
      await this._send(ip, buildClockControl(p, this._next(), on));
      await new Promise((r) => setTimeout(r, 400));
      const after = await this.query(ip);
      if (after && after.preferred === on) return { verified: true, status: after };
      if (!after && !before) return { verified: false, status: null }; // device never answers status: cannot check
    }
    return { verified: false, status: this.status.get(ip) || null };
  }

  preferredOf(ip) { const s = this.status.get(ip); return s ? s.preferred : null; }
}

module.exports = { buildClockControl, parseClockStatus, ClockSettings, SETTINGS_PORT };
