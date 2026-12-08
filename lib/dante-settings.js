'use strict';
// Dante device settings: identify, sample rate, encoding, latency and reboot.
// Layouts follow the open-source netaudio project (chris-ritsen/network-audio-controller, netaudio-core
// commands/settings.rs and commands/mod.rs). They have NOT yet been verified against a device here, so the
// UI marks them experimental, and sample rate, encoding and latency are read back from the device's mDNS
// announcement (TXT keys rate, en, latency_ns) after each change.
//
// Settings packets go to UDP 8700:
//   FF FF | total length u16 | message id u16 | 00 00 | device id (MAC + 00 00) | "Audinate" | 07 | kind | tail
//   identify:     kind 0x31, MAC 0,          tail 00 63 00 00 00 64
//   sample rate:  kind 0x27, MAC "RT\0\0\0\0", tail 0x0081 u16, 100 u32, 1 u32, rate u32
//   encoding:     kind 0x27, MAC "RT\0\0\0\0", tail 0x0083 u16, 100 u32, 1 u32, bits u32
//   reboot:       kind 0x3a, controller's MAC, tail 0x0090 u16, 100 u32, 1 u16, 0 u16 (0 = reboot, 1 = factory reset)
// Latency is an ARC command (opcode 0x1101) to the device's ARC port:
//   27 FF | length | seq | 11 01 | 00 00 | 22-byte preamble | latency ns u32 | latency ns u32

const MAGIC = Buffer.from('Audinate', 'latin1');
const AUDIO_CONFIG_MAC = Buffer.from([0x52, 0x54, 0, 0, 0, 0]); // "RT"
const LATENCY_PREAMBLE = Buffer.from([0x05, 0x04, 0x82, 0x05, 0x00, 0x20, 0x02, 0x11, 0x00, 0x04, 0x83, 0x01, 0x00, 0x24, 0x03, 0x10, 0x00, 0x04, 0x83, 0x02, 0x83, 0x06]);

const SAMPLE_RATES = [44100, 48000, 88200, 96000, 176400, 192000];
const ENCODINGS = [16, 24, 32];
const LATENCIES_MS = [0.15, 0.25, 0.5, 1, 2, 5];

function settingsPacket(msgId, mac, kind, tail) {
  const body = Buffer.concat([Buffer.alloc(2), Buffer.from(mac), Buffer.alloc(2), MAGIC, Buffer.from([0x07, kind]), Buffer.from(tail)]);
  const head = Buffer.alloc(6);
  head.writeUInt16BE(0xffff, 0); head.writeUInt16BE(6 + body.length, 2); head.writeUInt16BE(msgId & 0xffff, 4);
  return Buffer.concat([head, body]);
}

const buildIdentify = (msgId) => settingsPacket(msgId, Buffer.alloc(6), 0x31, [0x00, 0x63, 0x00, 0x00, 0x00, 0x64]);

function audioConfig(msgId, what, value) {
  const t = Buffer.alloc(14);
  t.writeUInt16BE(what, 0); t.writeUInt32BE(100, 2); t.writeUInt32BE(1, 6); t.writeUInt32BE(value, 10);
  return settingsPacket(msgId, AUDIO_CONFIG_MAC, 0x27, t);
}
function buildSetSampleRate(msgId, rate) {
  if (!SAMPLE_RATES.includes(rate)) throw new Error(`unsupported sample rate ${rate}`);
  return audioConfig(msgId, 0x0081, rate);
}
function buildSetEncoding(msgId, bits) {
  if (!ENCODINGS.includes(bits)) throw new Error(`unsupported encoding ${bits}`);
  return audioConfig(msgId, 0x0083, bits);
}

function buildReboot(msgId, hostMac) {
  if (!hostMac || hostMac.length !== 6 || hostMac.every((b) => b === 0)) throw new Error("reboot needs this computer's network (MAC) address");
  const t = Buffer.alloc(10);
  t.writeUInt16BE(0x0090, 0); t.writeUInt32BE(100, 2); t.writeUInt16BE(1, 6); t.writeUInt16BE(0, 8);
  return settingsPacket(msgId, hostMac, 0x3a, t);
}

function buildSetLatency(seq, ms) {
  if (!LATENCIES_MS.includes(ms)) throw new Error(`unsupported latency ${ms} ms`);
  const ns = Buffer.alloc(4); ns.writeUInt32BE(Math.round(ms * 1e6), 0);
  const body = Buffer.concat([Buffer.alloc(2), LATENCY_PREAMBLE, ns, ns]);
  const h = Buffer.alloc(8);
  h[0] = 0x27; h[1] = 0xff; h.writeUInt16BE(8 + body.length, 2); h.writeUInt16BE(seq & 0xffff, 4); h.writeUInt16BE(0x1101, 6);
  return Buffer.concat([h, body]);
}

/** "aa:bb:cc:dd:ee:ff" -> Buffer(6), or null. */
function macBytes(s) {
  const hex = String(s || '').replace(/[:-]/g, '');
  return /^[0-9a-f]{12}$/i.test(hex) ? Buffer.from(hex, 'hex') : null;
}

/** MAC of this computer's interface on the same subnet as ip (falls back to the first non-internal IPv4 one). */
function hostMacFor(ip, interfaces = require('os').networkInterfaces()) {
  const n = (a) => a.split('.').reduce((x, o) => ((x << 8) | Number(o)) >>> 0, 0);
  let first = null;
  for (const list of Object.values(interfaces)) for (const a of list || []) {
    if (a.family !== 'IPv4' && a.family !== 4) continue;
    if (a.internal) continue;
    const mac = macBytes(a.mac);
    if (!mac || mac.every((b) => b === 0)) continue;
    first ||= mac;
    const m = n(a.netmask || '255.255.255.0');
    if (((n(a.address) & m) >>> 0) === ((n(ip) & m) >>> 0)) return mac;
  }
  return first;
}

module.exports = { buildIdentify, buildSetSampleRate, buildSetEncoding, buildReboot, buildSetLatency, hostMacFor, macBytes, SAMPLE_RATES, ENCODINGS, LATENCIES_MS };
