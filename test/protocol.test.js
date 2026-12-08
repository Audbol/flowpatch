'use strict';
// Packet builder / parser self-tests (no hardware needed).
const assert = require('assert');
const P = require('../lib/dante-protocol');
const { parsePacket, encodeName } = require('../lib/mdns');

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('ok -', name); };

t('header + channel count request', () => {
  const b = P.build.channelCount(0x1234);
  assert.strictEqual(b.toString('hex'), '27ff000a123410000000');
});

t('rx page request starts at channel 17', () => {
  const b = P.build.rxChannels(1, 17);
  assert.strictEqual(b.toString('hex'), '27ff001000013000' + '0000000100110000');
});

t('add subscription layout', () => {
  const b = P.build.addSubscription(7, 3, 'Mic 1', 'STAGE');
  assert.strictEqual(b.readUInt16BE(2), b.length);
  assert.strictEqual(b.readUInt16BE(6), P.OP.ADD_SUBSCRIPTION);
  assert.strictEqual(b.readUInt16BE(12), 3);             // rx channel
  assert.strictEqual(b.readUInt16BE(14), 52);            // tx channel name offset
  assert.strictEqual(b.readUInt16BE(16), 52 + 6);        // tx device name offset
  assert.strictEqual(P.label(b, 52), 'Mic 1');
  assert.strictEqual(P.label(b, 58), 'STAGE');
});

t('remove subscription', () => {
  assert.strictEqual(P.build.removeSubscription(2, 5).toString('hex'), '27ff001000023014' + '0000000100000005');
});

t('parse rx channel page (synthetic reply)', () => {
  // 2 entries of 20 bytes at offset 12, strings after
  const strings = Buffer.from('In 1\0In 2\0Mic 7\0STAGE\0');
  const base = 12 + 2 * 20;
  const buf = Buffer.alloc(base + strings.length);
  buf.writeUInt16BE(0x27ff, 0); buf.writeUInt16BE(buf.length, 2); buf.writeUInt16BE(0x3000, 6); buf.writeUInt16BE(1, 8);
  strings.copy(buf, base);
  const off = (s) => base + strings.indexOf(s);
  // entry 1: subscribed to Mic 7 @ STAGE, status 9
  buf.writeUInt16BE(1, 12); buf.writeUInt16BE(off('Mic 7'), 18); buf.writeUInt16BE(off('STAGE'), 20); buf.writeUInt16BE(off('In 1'), 22); buf.writeUInt16BE(9, 26);
  // entry 2: unsubscribed
  buf.writeUInt16BE(2, 32); buf.writeUInt16BE(off('In 2'), 42);
  const rx = P.parse.rxChannels(buf, 2, 'ME');
  assert.deepStrictEqual(rx[0], { num: 1, name: 'In 1', txDevice: 'STAGE', txChannel: 'Mic 7', status: 9 });
  assert.deepStrictEqual(rx[1], { num: 2, name: 'In 2', txDevice: null, txChannel: null, status: 0 });
});

t('parsers survive garbage', () => {
  const junk = Buffer.from('27ff0005', 'hex');
  assert.deepStrictEqual(P.parse.rxChannels(junk, 16, 'x'), []);
  assert.deepStrictEqual(P.parse.txChannels(junk, 1, 16), []);
  assert.deepStrictEqual(P.parse.channelCount(junk), { tx: 0, rx: 0 });
});

t('mDNS response parsing (PTR + SRV + A)', () => {
  const hdr = Buffer.alloc(12); hdr.writeUInt16BE(0x8400, 2); hdr.writeUInt16BE(3, 6);
  const rr = (name, type, rdata) => { const f = Buffer.alloc(10); f.writeUInt16BE(type, 0); f.writeUInt16BE(1, 2); f.writeUInt32BE(120, 4); f.writeUInt16BE(rdata.length, 8); return Buffer.concat([encodeName(name), f, rdata]); };
  const srv = Buffer.concat([Buffer.from([0, 0, 0, 0, 0x11, 0x58]), encodeName('amp.local')]);
  const pkt = Buffer.concat([hdr,
    rr('_netaudio-arc._udp.local', 12, encodeName('AMP-1._netaudio-arc._udp.local')),
    rr('AMP-1._netaudio-arc._udp.local', 33, srv),
    rr('amp.local', 1, Buffer.from([192, 168, 1, 50]))]);
  const p = parsePacket(pkt);
  assert.strictEqual(p.records[0].data, 'AMP-1._netaudio-arc._udp.local');
  assert.strictEqual(p.records[1].data.port, 4440);
  assert.strictEqual(p.records[2].data, '192.168.1.50');
});


const PTP = require('../lib/ptp');
t('PTPv1 Sync captured from a real Dante leader', () => {
  const b = Buffer.from('000100015f44464c5400000000000000000000000101e0d55ee2391b0001a11300000008000000000000000000000000000000000001e0d55ee2391b0001a113000000fe44464c540000000000000000000000fe0000000000000000000000fe44464c540001e0d55ee2391b00000001000000000000000000000000', 'hex');
  assert.strictEqual(b.length, 124);
  const m = PTP.parse(b);
  assert.strictEqual(m.kind, 'lead'); assert.strictEqual(m.domain, '_DFLT'); assert.strictEqual(m.clockId, 'e0:d5:5e:e2:39:1b');
  assert.strictEqual(m.stratum, 254); assert.strictEqual(m.preferred, false); assert.strictEqual(m.syncIntervalMs, 250);
  const tr = new PTP.Tracker(); tr.note('10.0.0.5', m);
  const f = Buffer.from(b); f[32] = 1; tr.note('10.0.0.6', PTP.parse(f));
  assert.strictEqual(tr.info('10.0.0.5')[0].role, 'leader');
  assert.strictEqual(tr.info('10.0.0.6')[0].role, 'follower');
  assert.strictEqual(tr.leaders().length, 1);
});

// Preferred Leader (clock settings, UDP 8700): layout from netaudio-core commands/clock.rs
t('clock control request and status layout', () => {
  const { buildClockControl, parseClockStatus } = require('../lib/dante-clock');
  const p = buildClockControl(0x0734, 7, true);
  assert.equal(p.length, 64);
  assert.deepEqual([...p.subarray(0, 6)], [0xff, 0xff, 0, 64, 0, 7]);
  assert.equal(p.subarray(16, 24).toString('latin1'), 'Audinate');
  assert.deepEqual([...p.subarray(24, 28)], [0x07, 0x34, 0x00, 0x21]);
  assert.deepEqual([...p.subarray(32, 34)], [0, 2]);
  assert.equal(p[36], 1);
  assert.equal(buildClockControl(0x073a, 1).length, 92);
  const st = Buffer.from(buildClockControl(0x0734, 1));
  st.writeUInt16BE(0x0020, 26); st[38] = 1; st[39] = 3;
  assert.deepEqual(parseClockStatus(st), { revision: 0x0734, preferred: true, stratum: 3, capabilities: null, flags: null, canPrefer: true, preferLocked: false });
  assert.equal(parseClockStatus(buildClockControl(0x0734, 1)), null);
});

// Level meters: heartbeat (FF FE) with a signal-presence record 0x8002 (layout from netaudio-core)
t('signal presence meters', () => {
  const { parseSignalPresence } = require('../lib/dante-meters');
  const recLen = 0x18 + 4, p = Buffer.alloc(0x20 + recLen);
  p.writeUInt16BE(0xfffe, 0); p.writeUInt16BE(p.length, 2);
  const r = p.subarray(0x20);
  r.writeUInt16BE(recLen, 0); r.writeUInt16BE(0x8002, 2); r.writeUInt16BE(4, 4); r.writeUInt16BE(recLen - 12, 6);
  r.writeUInt16BE(2, 12); r.writeUInt16BE(1, 16); r.writeUInt16BE(0x18, 20);
  r[0x18] = 12; r[0x19] = 255; r[0x1a] = 0;
  const [l] = parseSignalPresence(p);
  assert.strictEqual(l.tx.get(1), -6); assert.strictEqual(l.tx.get(2), null); assert.strictEqual(l.rx.get(1), 0);
});

t('meter levels are kept between level packets while the device heartbeats', () => {
  const { MeterListener } = require('../lib/dante-meters');
  const recLen = 0x18 + 4, lv = Buffer.alloc(0x20 + recLen);
  lv.writeUInt16BE(0xfffe, 0); lv.writeUInt16BE(lv.length, 2);
  const r = lv.subarray(0x20);
  r.writeUInt16BE(recLen, 0); r.writeUInt16BE(0x8002, 2); r.writeUInt16BE(4, 4); r.writeUInt16BE(recLen - 12, 6);
  r.writeUInt16BE(2, 12); r.writeUInt16BE(1, 16); r.writeUInt16BE(0x18, 20); r[0x18] = 12;
  const hb = Buffer.alloc(0x20); hb.writeUInt16BE(0xfffe, 0); hb.writeUInt16BE(0x20, 2); // heartbeat without levels
  const logs = [], ml = new MeterListener({ log: (_, m) => logs.push(m) });
  const realNow = Date.now; let now = 1e6; Date.now = () => now;
  try {
    const from = { address: '10.0.0.5' }, send = (b) => ml.sock.emit('message', b, from);
    send(lv);
    assert.strictEqual(ml.of('10.0.0.5').tx[1], -6);
    assert.ok(logs.some((m) => m.includes('hearing levels from 10.0.0.5')));
    for (let i = 0; i < 8; i++) { now += 1000; send(hb); }
    assert.ok(ml.of('10.0.0.5'), 'kept: 8 s since the last levels, but heartbeats continue');
    now += 6000;
    assert.strictEqual(ml.of('10.0.0.5'), null, 'cleared: no heartbeat for 6 s');
    send(hb); now += 7000; send(hb);
    assert.strictEqual(ml.of('10.0.0.5'), null, 'cleared: heartbeats, but no levels for 21 s');
    send(lv);
    assert.strictEqual(ml.of('10.0.0.5').at, now);
  } finally { Date.now = realNow; ml.close(); }
});

t('simulated signal: outputs play it and wired inputs follow', () => {
  const { SimDriver } = require('../lib/sim-driver');
  const sim = new SimDriver();
  sim.setSignal('STAGEBOX-A', null, 'tone', -12);
  let m = sim.meters();
  assert.strictEqual(m['STAGEBOX-A'].tx[5], -12);
  assert.strictEqual(m['FOH-CONSOLE'].rx[5], -12, 'FOH input 5 is fed by Mic 5');
  assert.strictEqual(m['FOH-CONSOLE'].rx[20], null, 'unwired input is silent');
  sim.setSignal('STAGEBOX-A', [5], 'off', 0);
  sim.setSignal('STAGEBOX-A', [6], 'tone', 0);
  m = sim.meters();
  assert.strictEqual(m['FOH-CONSOLE'].rx[5], null);
  assert.strictEqual(m['FOH-CONSOLE'].rx[6], 0, 'a 0 dBFS tone clips');
  sim.setSignal('STAGEBOX-A', [5, 6], 'device', 0);
  assert.deepStrictEqual(sim.devices().find((d) => d.name === 'STAGEBOX-A').signal, { type: 'tone', level: -12, ch: {} });
  sim.setSignal('STAGEBOX-A', null, 'tone', -99);
  assert.strictEqual(sim.meters()['STAGEBOX-A'].tx[1], -60, 'level is limited to -60..0 dBFS');
  assert.throws(() => sim.setSignal('STAGEBOX-A', null, 'device', 0));
});

console.log(`\n${n} tests passed`);
