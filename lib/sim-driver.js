'use strict';
// Virtual Dante and AVB devices so the controller can be used and demoed without hardware.

const { EventEmitter } = require('events');
const { describeStatus } = require('./dante-protocol');

const PRESETS = [
  { name: 'STAGEBOX-A', model: 'Virtual Stagebox 32x16', tx: 32, rx: 16, txPrefix: 'Mic', rxPrefix: 'Out' },
  { name: 'FOH-CONSOLE', model: 'Virtual Mixing Console', tx: 24, rx: 32, txPrefix: 'Mix', rxPrefix: 'In' },
  { name: 'DSP-CORE', model: 'Virtual DSP 16x16', tx: 16, rx: 16, txPrefix: 'Zone', rxPrefix: 'Src' },
  { name: 'AMP-RACK-1', model: 'Virtual 8ch Amplifier', tx: 0, rx: 8, txPrefix: '', rxPrefix: 'Amp' },
  { name: 'RECORDER-PC', model: 'Virtual Soundcard', tx: 16, rx: 32, txPrefix: 'Play', rxPrefix: 'Rec' },
  { name: 'WALLPLATE-LOBBY', model: 'Virtual 2x2 Wallplate', tx: 2, rx: 2, txPrefix: 'Line', rxPrefix: 'Spk' },
];

// Simulated AVB (Milan) devices: input streams and output streams, each with its channels. Every stream is
// AAF, 8 channels, 48 kHz; a device may use only some of a stream's channels (the amplifier). Same as sim.rs.
const nums = (p, a, b) => Array.from({ length: b - a + 1 }, (_, k) => `${p} ${a + k}`);
const AVB_PRESETS = [
  { name: 'AVB-STAGEBOX', model: 'Virtual Milan Stagebox 16x8',
    ins: [['Monitor mix', nums('Mon', 1, 8)]],
    outs: [['Mic 1-8', nums('Mic', 1, 8)], ['Mic 9-16', nums('Mic', 9, 16)]] },
  { name: 'AVB-CONSOLE', model: 'Virtual Milan Console',
    ins: [['Stage 1-8', nums('Ch', 1, 8)], ['Stage 9-16', nums('Ch', 9, 16)]],
    outs: [['Mains + aux', ['Main L', 'Main R', ...nums('Aux', 1, 6)]]] },
  { name: 'AVB-AMP', model: 'Virtual Milan Amplifier 4ch',
    ins: [['Amp feed', ['Amp A', 'Amp B', 'Amp C', 'Amp D']]],
    outs: [] },
];
const AVB_FORMAT = 'AAF · 8 ch · 48 kHz · 32-bit';
const AVB_READ_ONLY = 'AVB connections are read-only in this version of FlowPatch. Change them in your AVB controller (such as Hive) for now.';
const isAvb = (d) => d.protocol === 'avb';
const avbPreset = (name) => AVB_PRESETS.find((p) => p.name === name);

class SimDriver extends EventEmitter {
  constructor({ log, lookup } = {}) {
    super();
    this.id = 'sim';
    this.log = log || (() => {});
    this.lookup = lookup || ((n) => this.devs.get(n) || null); // (deviceName) -> device from any driver
    this.devs = new Map();
    this.preferred = new Set(['FOH-CONSOLE']);
    PRESETS.forEach((p, i) => {
      this.devs.set(p.name, {
        name: p.name, driver: this.id, protocol: 'dante', ip: `10.0.0.${21 + i}`, port: 4440, model: p.model, manufacturer: 'Simulator',
        online: true, error: null, sampleRate: 48000, latencyMs: 1, encoding: 24,
        signal: { type: 'auto', level: -18, ch: {} }, // simulated test signal on the outputs (see SIGNALS)
        tx: Array.from({ length: p.tx }, (_, k) => ({ num: k + 1, name: `${p.txPrefix} ${k + 1}` })),
        rx: Array.from({ length: p.rx }, (_, k) => ({ num: k + 1, name: `${p.rxPrefix} ${k + 1}`, txDevice: null, txChannel: null, status: 0 })),
      });
    });
    // A few starting routes so the canvas has something on it.
    const seed = (rxd, rxn, txd, txc) => Object.assign(this.devs.get(rxd).rx[rxn - 1], { txDevice: txd, txChannel: txc, status: 9 });
    for (let k = 1; k <= 16; k++) seed('FOH-CONSOLE', k, 'STAGEBOX-A', `Mic ${k}`);
    seed('AMP-RACK-1', 1, 'FOH-CONSOLE', 'Mix 1');
    seed('AMP-RACK-1', 2, 'FOH-CONSOLE', 'Mix 2');
    AVB_PRESETS.forEach((p) => {
      const tx = p.outs.flatMap(([, c]) => c), rx = p.ins.flatMap(([, c]) => c);
      this.devs.set(p.name, {
        name: p.name, driver: this.id, protocol: 'avb', ip: '', port: 0, model: p.model, manufacturer: 'Simulator',
        online: true, error: null, sampleRate: 48000, latencyMs: null, encoding: null,
        tx: tx.map((name, k) => ({ num: k + 1, name })),
        rx: rx.map((name, k) => ({ num: k + 1, name, txDevice: null, txChannel: null, status: 0 })),
      });
    });
    // AVB: stagebox -> console, console's mains and aux -> stagebox monitors and amplifier.
    const avb = (rxd, rxn, txd, txc) => Object.assign(this.devs.get(rxd).rx[rxn - 1], { txDevice: txd, txChannel: txc, status: 101 });
    for (let k = 1; k <= 16; k++) avb('AVB-CONSOLE', k, 'AVB-STAGEBOX', `Mic ${k}`);
    ['Main L', 'Main R', ...nums('Aux', 1, 6)].forEach((n, k) => avb('AVB-STAGEBOX', k + 1, 'AVB-CONSOLE', n));
    ['Main L', 'Main R', 'Aux 1', 'Aux 2'].forEach((n, k) => avb('AVB-AMP', k + 1, 'AVB-CONSOLE', n));
  }

  start() { this.log('info', `Simulator started with ${this.devs.size} virtual devices`); this._reresolve(); return this; }
  stop() {}
  owns(name) { return this.devs.has(name); }

  devices() {
    const leader = this._leader();
    return [...this.devs.values()].map((d) => {
      const out = {
        ...d, tx: d.tx.map((c) => ({ ...c })),
        rx: d.rx.map((c) => ({ ...c, statusInfo: describeStatus(c.status) })),
        clock: d.online && !isAvb(d) ? [simClock(d, d.name === leader, this.preferred.has(d.name))] : [],
        preferredLeader: isAvb(d) ? null : this.preferred.has(d.name),
      };
      if (isAvb(d)) { out.avb = this._avbInfo(out); delete out.signal; }
      return out;
    });
  }

  /** The AVB view of a simulated AVB device: its streams, what feeds them and their state, from its channels' routes. */
  _avbInfo(d) {
    const p = avbPreset(d.name);
    const i = AVB_PRESETS.indexOf(p);
    const rank = { error: 3, warn: 2, ok: 1, none: 0 };
    const ranges = (list) => { let first = 1; return list.map(([name, chans]) => { const r = [name, chans, first, first + chans.length - 1]; first += chans.length; return r; }); };
    const inputs = ranges(p.ins).map(([name, , lo, hi], index) => {
      const routed = d.rx.filter((c) => c.num >= lo && c.num <= hi && c.txDevice);
      const worst = routed.reduce((w, c) => (!w || rank[c.statusInfo.state] > rank[w.statusInfo.state] ? c : w), null);
      const t = routed[0] && avbPreset(routed[0].txDevice);
      const ts = t && t.outs.find(([, cs]) => cs.includes(routed[0].txChannel));
      return { index, name, format: AVB_FORMAT, channels: 8, firstCh: lo, lastCh: hi, talker: routed[0]?.txDevice ?? null, talkerStream: ts ? ts[0] : null,
        listeners: 0, state: worst ? worst.statusInfo.state : 'none', status: worst ? worst.statusInfo.label : 'Not connected' };
    });
    const outputs = ranges(p.outs).map(([name, chans, lo, hi], index) => {
      const fed = new Set();
      for (const l of this.devs.values()) {
        if (!isAvb(l) || !l.online) continue;
        ranges(avbPreset(l.name).ins).forEach(([, , a, b], si) => {
          if (l.rx.some((c) => c.num >= a && c.num <= b && c.txDevice === d.name && chans.includes(c.txChannel))) fed.add(`${l.name}/${si}`);
        });
      }
      const n = fed.size;
      return { index, name, format: AVB_FORMAT, channels: 8, firstCh: lo, lastCh: hi, talker: null, talkerStream: null,
        listeners: n, state: n ? 'ok' : 'none', status: n ? `${n} listener stream(s)` : 'No listeners' };
    });
    const hex = (n, w) => n.toString(16).toUpperCase().padStart(w, '0');
    return {
      entityId: `0x02FB00FFFE${hex(i + 1, 6)}`, mac: `02:fb:00:00:00:${hex(i + 1, 2).toLowerCase()}`, milan: true,
      firmware: '1.0 (simulated)', serial: `SIM-${String(i + 1).padStart(4, '0')}`, group: 'Simulator',
      gptpGrandmaster: '02:fb:00:ff:fe:00:00:ff', gptpDomain: 0, inputs, outputs,
    };
  }

  // Simulated clock election: FOH-CONSOLE is the preferred leader; if it is offline the
  // online device with the lowest clock id wins, as Dante would by MAC address.
  _leader() {
    const online = [...this.devs.values()].filter((d) => d.online && !isAvb(d));
    online.sort((a, b) => a.ip.localeCompare(b.ip));
    return (online.find((d) => this.preferred.has(d.name)) || online[0])?.name || null;
  }
  clockListening() { return true; }
  clockLeaders() {
    const n = this._leader(); const d = n && this.devs.get(n);
    return d ? [{ ip: d.ip, device: d.name, info: simClock(d, true, this.preferred.has(d.name)) }] : [];
  }
  /** Simulated meters: each output plays its test signal (see setSignal); inputs show their source's level. */
  meters() {
    const t = Date.now() / 1000, out = {};
    const txLevel = (d, c) => {
      if (!d || !d.online) return null;
      const seed = [...(d.name + c.num)].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) % 1000003, 7) % 1000;
      const sig = d.signal.ch[c.num] || d.signal;
      return signalLevel(sig.type, sig.level, t, seed);
    };
    for (const d of this.devs.values()) {
      if (!d.online || isAvb(d)) continue; // AVB has no standard way to report levels
      const tx = {}, rx = {};
      d.tx.forEach((c) => { tx[c.num] = txLevel(d, c); });
      d.rx.forEach((c) => {
        const src = c.txDevice && this.devs.get(c.txDevice);
        const sc = src && src.tx.find((x) => x.name === c.txChannel);
        rx[c.num] = sc && c.status === 9 && !isAvb(src) ? txLevel(src, sc) : null;
      });
      out[d.name] = { tx, rx };
    }
    return out;
  }
  async setPreferredLeader(name, on) {
    if (!this.devs.has(name)) throw new Error(`unknown device ${name}`);
    if (isAvb(this.devs.get(name))) throw new Error("AVB devices follow the gPTP grandmaster; FlowPatch can't change it.");
    if (on) this.preferred.add(name); else this.preferred.delete(name);
    this.emit('change');
    return { verified: true };
  }

  /** 9 = connected, 1 = unresolved (source missing, offline or no such channel), 14 = sample rates differ.
   *  AVB receivers: 101 = connected, 102 = talker not found. */
  _resolveStatus(txDevice, txChannel, rx) {
    const src = this.lookup(txDevice);
    if (rx && isAvb(rx)) return src && src.online && src.tx.some((c) => c.name === txChannel) ? 101 : 102;
    if (!src || !src.online) return 1; // unresolved
    if (!src.tx.some((c) => c.name === txChannel)) return 1;
    if (rx && rx.sampleRate && src.sampleRate && rx.sampleRate !== src.sampleRate) return 14;
    return 9;
  }

  _reresolve() {
    let changed = false;
    for (const d of this.devs.values()) for (const c of d.rx) {
      if (!c.txDevice) continue;
      const s = this._resolveStatus(c.txDevice, c.txChannel, d);
      if (s !== c.status) { c.status = s; changed = true; }
    }
    if (changed) this.emit('change');
  }

  async subscribe(rxDevice, rxNum, txDevice, txChannel) {
    const d = this.devs.get(rxDevice);
    const t = this.devs.get(txDevice);
    if ((d && isAvb(d)) || (t && isAvb(t))) throw new Error(AVB_READ_ONLY);
    const ch = d && d.rx.find((c) => c.num === rxNum);
    if (!ch) throw new Error(`no rx channel ${rxDevice}:${rxNum}`);
    Object.assign(ch, { txDevice, txChannel, status: 8 });
    this.emit('change');
    setTimeout(() => { if (ch.txDevice === txDevice && ch.txChannel === txChannel) { ch.status = this._resolveStatus(txDevice, txChannel, d); this.emit('change'); } }, 350 + Math.random() * 400);
  }

  async unsubscribe(rxDevice, rxNum) {
    const d = this.devs.get(rxDevice);
    if (d && isAvb(d)) throw new Error(AVB_READ_ONLY);
    const ch = d && d.rx.find((c) => c.num === rxNum);
    if (!ch) throw new Error(`no rx channel ${rxDevice}:${rxNum}`);
    Object.assign(ch, { txDevice: null, txChannel: null, status: 0 });
    this.emit('change');
  }

  /** Test signal on a simulated device's outputs: all of them (channels null) or some.
   *  type: one of SIGNALS, or 'device' to make those channels follow the device setting again. */
  setSignal(name, channels, type, level) {
    const d = this.devs.get(name); if (!d) throw new Error(`unknown device ${name}`);
    if (isAvb(d)) throw new Error("Simulated AVB devices have no test signal: AVB devices don't report levels.");
    if (!SIGNALS.includes(type) && !(channels && type === 'device')) throw new Error(`unknown signal type ${type}`);
    const lv = Math.max(-60, Math.min(0, Number.isFinite(+level) ? +level : -18));
    if (!channels) { d.signal = { type, level: lv, ch: {} }; }
    else for (const n of channels) { if (type === 'device') delete d.signal.ch[n]; else d.signal.ch[n] = { type, level: lv }; }
    this.emit('change');
  }

  /** Simulated device settings: applied at once, always "verified". */
  async deviceSetting(name, setting, value) {
    const d = this.devs.get(name); if (!d) throw new Error(`unknown device ${name}`);
    if (!d.online) throw new Error(`${name} is offline`);
    if (isAvb(d)) throw new Error('Changing AVB device settings comes in a later version of FlowPatch.');
    const ok = { sampleRate: [44100, 48000, 88200, 96000, 176400, 192000], encoding: [16, 24, 32], latency: [0.15, 0.25, 0.5, 1, 2, 5] }[setting];
    if (!ok) throw new Error(`unknown setting ${setting}`);
    if (!ok.includes(value)) throw new Error(`unsupported ${setting} ${value}`);
    d[setting === 'latency' ? 'latencyMs' : setting] = value;
    this.emit('change');
    if (setting === 'sampleRate') this._reresolve(); // subscriptions across sample rates stop
    return { verified: true };
  }
  async deviceAction(name, action) {
    const d = this.devs.get(name); if (!d) throw new Error(`unknown device ${name}`);
    if (!d.online) throw new Error(`${name} is offline`);
    if (isAvb(d)) throw new Error('Identify and Reboot for AVB devices come in a later version of FlowPatch.');
    if (action === 'identify') { this.log('info', `${name}: identify (simulated: its block flashes on the canvas)`); return { ok: true }; }
    if (action !== 'reboot') throw new Error(`unknown action ${action}`);
    this.setOnline(name, false);
    setTimeout(() => { if (this.devs.get(name) === d) this.setOnline(name, true); }, 5000).unref?.();
    return { ok: true };
  }

  setOnline(name, online) {
    const d = this.devs.get(name);
    if (!d) return;
    d.online = online;
    this.log(online ? 'info' : 'warn', `${name} ${online ? 'came online' : 'went offline'} (simulated)`);
    this.emit('change');
    setTimeout(() => this._reresolve(), 300);
  }

  async renameDevice(oldName, newName) {
    if (this.devs.has(newName)) throw new Error(`A device named ${newName} already exists`);
    const d = this.devs.get(oldName); if (!d) throw new Error('unknown device');
    if (isAvb(d)) throw new Error('Renaming AVB devices comes in a later version of FlowPatch.');
    this.devs.delete(oldName); d.name = newName; this.devs.set(newName, d);
    d.rx.forEach((c) => { if (c.txDevice === oldName) c.txDevice = newName; });
    this.emit('change'); this._reresolve();
  }

  async renameChannel(device, side, num, name) {
    const d = this.devs.get(device); if (!d) throw new Error('unknown device');
    if (isAvb(d)) throw new Error('Renaming AVB channels comes in a later version of FlowPatch.');
    const list = side === 'rx' ? d.rx : d.tx;
    if (side === 'tx' && list.some((c) => c.name === name && c.num !== num)) throw new Error(`${device} already has a transmit channel named ${name}`);
    const c = list.find((x) => x.num === num); if (!c) throw new Error('no such channel');
    c.name = name;
    this.emit('change'); this._reresolve();
  }

  refresh() { this._reresolve(); this.emit('change'); }
}

// Test signals for simulated outputs. level = dBFS: the tone's level, the noise's average, the programme's
// typical level (peaks go higher) or the speech's loudest syllables. 'auto' = varied demo programme, some silent.
const SIGNALS = ['auto', 'off', 'tone', 'noise', 'music', 'speech'];
const rnd = (n) => { const x = Math.sin(n * 12.9898) * 43758.5453; return x - Math.floor(x); };
function signalLevel(type, level, t, seed) {
  let v;
  switch (type) {
    case 'off': return null;
    case 'tone': v = level; break;
    case 'noise': v = level + (rnd(Math.floor(t * 20) + seed * 7.1) - 0.5) * 2; break;
    case 'music': {
      const hit = 10 * Math.max(0, Math.sin(t * (1.9 + (seed % 4) * 0.3) + seed * 0.3)) ** 16;
      v = level - 3 + 6 * Math.sin(t * (0.5 + (seed % 7) / 10) + seed) + 3 * Math.sin(t * 4.7 + seed * 1.3) + hit;
      break;
    }
    case 'speech': {
      if (Math.sin(t * 1.7 + seed) < -0.75) return null; // short pause between phrases
      const e = Math.abs(Math.sin(t * Math.PI * 3.6 + seed)) ** 1.5 * (0.7 + 0.3 * Math.sin(t * 1.3 + seed));
      v = level + 20 * Math.log10(Math.max(e, 0.05));
      break;
    }
    default: { // 'auto': a slow swell, a faster wobble and short hits now and then; some channels silent
      if (seed % 5 === 0) return null;
      const hit = 14 * Math.max(0, Math.sin(t * (1.7 + (seed % 4) * 0.4) + seed * 0.3)) ** 16;
      v = -30 + 14 * Math.sin(t * (0.6 + (seed % 7) / 5) + seed) + 6 * Math.sin(t * 5.3 + seed * 1.7) + hit;
    }
  }
  return Math.max(-72, Math.min(0, Math.round(v * 2) / 2));
}

function simClock(d, leader, preferred) {
  const last = Number(d.ip.split('.').pop());
  const pref = leader && !!preferred;
  return { role: leader ? 'leader' : 'follower', ptpVersion: 1, domain: '_DFLT', clockId: `00:1d:c1:00:00:${last.toString(16).padStart(2, '0')}`, grandmaster: null, preferred: pref, stratum: leader ? (pref ? 1 : 254) : null, priority1: null, syncIntervalMs: leader ? 250 : null, lastHeardMs: Date.now() };
}

module.exports = { SimDriver, AVB_READ_ONLY };
