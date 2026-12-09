'use strict';
// Dante ARC (Audio Routing Control) packet builders / parsers.
//
// The packet layout below is based on publicly documented community
// interoperability research (e.g. the open-source "network-audio-controller"
// project). It is NOT an official Audinate specification and may not cover
// every device/firmware. Everything here is defensive: parsers never throw on
// short or unexpected packets, they return what they could read.
//
// Header (8 bytes, big endian):
//   u8  0x27        protocol marker
//   u8  0xff        protocol marker / flags
//   u16 length      total packet length in bytes
//   u16 sequence    transaction id, echoed by the device
//   u16 opcode
// Responses then carry u16 result (0x0001 = OK) at offset 8.

const OP = {
  CHANNEL_COUNT: 0x1000,
  DEVICE_NAME: 0x1002,
  DEVICE_INFO: 0x1003,
  TX_CHANNELS: 0x2000,
  TX_FRIENDLY_NAMES: 0x2010,
  RX_CHANNELS: 0x3000,
  ADD_SUBSCRIPTION: 0x3010,
  REMOVE_SUBSCRIPTION: 0x3014,
};

const PAGE_SIZE = 16;
const SUB_NAME_BASE = 52; // absolute offset where names start in an add-subscription packet

// Community-observed subscription status codes. Unknown codes are shown as "status N".
const SUB_STATUS = {
  0: { label: 'No subscription', state: 'none' },
  1: { label: 'Unresolved', state: 'warn' },
  2: { label: 'Unresolved', state: 'warn' },
  3: { label: 'Unresolvable', state: 'error' },
  4: { label: 'Resolve failed', state: 'error' },
  6: { label: 'Self-subscribed', state: 'ok' },
  7: { label: 'Idle', state: 'warn' },
  8: { label: 'In progress', state: 'warn' },
  9: { label: 'Connected (unicast)', state: 'ok' },
  10: { label: 'Connected (multicast)', state: 'ok' },
  14: { label: 'No receive (format mismatch?)', state: 'error' },
  // AVB streams (FlowPatch's own codes; the AVB driver adds the reason to the label)
  101: { label: 'Connected (AVB stream)', state: 'ok' },
  102: { label: 'Talker not found on the network', state: 'warn' },
  103: { label: 'No stream reservation', state: 'error' },
  104: { label: "Connecting: waiting for the talker's stream", state: 'warn' },
  105: { label: 'Stream formats differ', state: 'error' },
  106: { label: 'This stream channel carries no channel on the talker', state: 'warn' },
};

function describeStatus(code) {
  return SUB_STATUS[code] || { label: `Status ${code}`, state: 'warn' };
}

function header(len, seq, opcode) {
  const h = Buffer.alloc(8);
  h[0] = 0x27; h[1] = 0xff;
  h.writeUInt16BE(len, 2);
  h.writeUInt16BE(seq & 0xffff, 4);
  h.writeUInt16BE(opcode, 6);
  return h;
}

function packet(seq, opcode, args) {
  const a = args || Buffer.from([0, 0]);
  return Buffer.concat([header(8 + a.length, seq, opcode), a]);
}

function pageArgs(startChannel) {
  const a = Buffer.alloc(8);
  a.writeUInt16BE(0, 0);
  a.writeUInt16BE(1, 2);
  a.writeUInt16BE(startChannel, 4);
  a.writeUInt16BE(0, 6);
  return a;
}

const build = {
  channelCount: (seq) => packet(seq, OP.CHANNEL_COUNT),
  deviceName: (seq) => packet(seq, OP.DEVICE_NAME),
  deviceInfo: (seq) => packet(seq, OP.DEVICE_INFO),
  txChannels: (seq, start) => packet(seq, OP.TX_CHANNELS, pageArgs(start)),
  txFriendlyNames: (seq, start) => packet(seq, OP.TX_FRIENDLY_NAMES, pageArgs(start)),
  rxChannels: (seq, start) => packet(seq, OP.RX_CHANNELS, pageArgs(start)),

  addSubscription(seq, rxChannel, txChannelName, txDeviceName) {
    const ch = Buffer.from(String(txChannelName), 'utf8');
    const dev = Buffer.from(String(txDeviceName), 'utf8');
    const fixed = Buffer.alloc(SUB_NAME_BASE - 8);
    fixed.writeUInt16BE(0x0000, 0);
    fixed.writeUInt16BE(0x0201, 2);
    fixed.writeUInt16BE(rxChannel, 4);
    fixed.writeUInt16BE(SUB_NAME_BASE, 6);                 // tx channel name offset
    fixed.writeUInt16BE(SUB_NAME_BASE + ch.length + 1, 8); // tx device name offset
    const args = Buffer.concat([fixed, ch, Buffer.from([0]), dev, Buffer.from([0])]);
    return packet(seq, OP.ADD_SUBSCRIPTION, args);
  },

  // Renaming (experimental: layout inferred, not verified on hardware)
  setDeviceName(seq, name) {
    return packet(seq, 0x1001, Buffer.concat([Buffer.from([0, 0]), Buffer.from(name, 'utf8'), Buffer.from([0])]));
  },
  setRxChannelName(seq, ch, name) {
    const a = Buffer.alloc(20); a.writeUInt16BE(0x0201, 2); a.writeUInt16BE(ch, 4); a.writeUInt16BE(28, 6);
    return packet(seq, 0x3001, Buffer.concat([a, Buffer.from(name, 'utf8'), Buffer.from([0])]));
  },
  setTxChannelName(seq, ch, name) {
    const a = Buffer.alloc(16); a.writeUInt16BE(0x0201, 2); a.writeUInt16BE(ch, 6); a.writeUInt16BE(24, 8);
    return packet(seq, 0x2013, Buffer.concat([a, Buffer.from(name, 'utf8'), Buffer.from([0])]));
  },

  removeSubscription(seq, rxChannel) {
    const a = Buffer.alloc(8);
    a.writeUInt16BE(0, 0);
    a.writeUInt16BE(1, 2);
    a.writeUInt16BE(0, 4);
    a.writeUInt16BE(rxChannel, 6);
    return packet(seq, OP.REMOVE_SUBSCRIPTION, a);
  },
};

// ---------- parsing ----------

function seqOf(buf) { return buf.length >= 6 ? buf.readUInt16BE(4) : -1; }
function opOf(buf) { return buf.length >= 8 ? buf.readUInt16BE(6) : -1; }
function resultOf(buf) { return buf.length >= 10 ? buf.readUInt16BE(8) : -1; }
/** 0x0001 = OK; 0x8112 = OK (seen on paged replies and from some devices on commands). */
function resultOk(buf) { const r = resultOf(buf); return r === 0x0001 || r === 0x8112; }

const PRINTABLE = /^[\x20-\x7e -￿]+$/;

function label(buf, off) {
  if (!off || off < 10 || off >= buf.length) return null;
  let end = off;
  while (end < buf.length && buf[end] !== 0) end++;
  if (end === off || end - off > 64) return null;
  const s = buf.toString('utf8', off, end);
  return PRINTABLE.test(s) ? s : null;
}

function u16(buf, off) { return off + 2 <= buf.length ? buf.readUInt16BE(off) : 0; }

const parse = {
  /** Channel counts; null for an error reply or one too short to hold them. Capped like the channel parsers (1024). */
  channelCount(buf) {
    if (buf.length < 16 || !resultOk(buf)) return null;
    return { tx: Math.min(u16(buf, 12), 1024), rx: Math.min(u16(buf, 14), 1024) };
  },

  deviceName(buf) {
    const s = label(buf, 10);
    return s || null;
  },

  // TX entries: 8 bytes each starting at offset 12: [num][flags][x][y], one of x/y is the name offset.
  txChannels(buf, start, expected) {
    const out = [];
    let prev = 0;
    for (let i = 0; i < expected; i++) {
      const base = 12 + i * 8;
      if (base + 8 > buf.length) break;
      const num = u16(buf, base);
      if (num < 1 || num > 1024 || num <= prev) break;
      prev = num;
      const name = label(buf, u16(buf, base + 6)) || label(buf, u16(buf, base + 4));
      out.push({ num, name: name || String(num).padStart(2, '0') });
    }
    return out;
  },

  // Friendly-name entries: 6 bytes each starting at offset 12: [index][channel number][nameOffset]
  txFriendlyNames(buf, expected) {
    const out = new Map();
    let prev = 0;
    for (let i = 0; i < expected; i++) {
      const base = 12 + i * 6;
      if (base + 6 > buf.length) break;
      const n2 = u16(buf, base + 2);
      const num = n2 >= 1 && n2 <= 1024 ? n2 : u16(buf, base);
      if (num < 1 || num > 1024 || num <= prev) break;
      prev = num;
      const name = label(buf, u16(buf, base + 4));
      if (name) out.set(num, name);
    }
    return out;
  },

  // RX entries: 20 bytes each starting at offset 12.
  rxChannels(buf, expected, selfName) {
    const out = [];
    let prev = 0;
    for (let i = 0; i < expected; i++) {
      const base = 12 + i * 20;
      if (base + 16 > buf.length) break;
      const num = u16(buf, base);
      if (num < 1 || num > 1024 || num <= prev) break;
      prev = num;
      // [num][?][format ptr][tx channel name][tx device name][rx name][rx status][subscription status] (verified on hardware)
      const txChOff = u16(buf, base + 6);
      const txDevOff = u16(buf, base + 8);
      const rxName = label(buf, u16(buf, base + 10)) || String(num).padStart(2, '0');
      const subStatus = u16(buf, base + 14);
      let txDevice = txDevOff ? label(buf, txDevOff) : null;
      let txChannel = txDevice ? (label(buf, txChOff) || rxName) : null;
      if (txDevice === '.') txDevice = selfName; // local loop-back subscription
      out.push({ num, name: rxName, txDevice, txChannel, status: txDevice ? subStatus : 0 });
    }
    return out;
  },
};

// Name limits count bytes (UTF-8), as the names are sent: the same rule as the desktop app.
function checkDeviceName(n) {
  if (typeof n !== 'string' || !n || Buffer.byteLength(n) > 31) throw new Error('Device names must be 1-31 characters');
  if (!/^[A-Za-z0-9-]+$/.test(n)) throw new Error("Device names may only use letters, digits and '-'");
  if (n.startsWith('-') || n.endsWith('-')) throw new Error("Device names cannot start or end with '-'");
}
function checkChannelName(n) {
  if (typeof n !== 'string' || !n || Buffer.byteLength(n) > 31) throw new Error('Channel names must be 1-31 characters');
  if (/[=.@\u0000-\u001f\u007f-\u009f]/.test(n)) throw new Error("Channel names cannot contain '=', '.' or '@'");
}

module.exports = { checkDeviceName, checkChannelName, OP, PAGE_SIZE, build, parse, seqOf, opOf, resultOf, resultOk, describeStatus, SUB_STATUS, label };
