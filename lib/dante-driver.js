'use strict';
// Live Dante network driver: mDNS discovery + ARC control over UDP.

const dgram = require('dgram');
const { EventEmitter } = require('events');
const { MdnsBrowser, T } = require('./mdns');
const P = require('./dante-protocol');
const PTP = require('./ptp');
const { ClockSettings } = require('./dante-clock');
const { MeterListener } = require('./dante-meters');
const DS = require('./dante-settings');
const { ipv4Interfaces } = require('./mdns');

const SERVICES = ['_netaudio-arc._udp.local', '_netaudio-chan._udp.local', '_netaudio-cmc._udp.local', '_netaudio-dbc._udp.local'];
const ARC = '_netaudio-arc._udp.local';
const OFFLINE_AFTER_MS = 45000;

class DanteDriver extends EventEmitter {
  constructor({ iface, log } = {}) {
    super();
    this.id = 'dante';
    this.iface = iface;
    this.log = log || (() => {});
    this.devs = new Map(); // name -> device
    this.hosts = new Map(); // hostname.local -> ip
    this.srv = new Map();   // instance -> { target, port }
    this.pending = new Map();
    this.seq = Math.floor(Math.random() * 0xffff);
    this.timers = [];
  }

  start() {
    this.sock = dgram.createSocket('udp4');
    this.sock.on('message', (m) => this._onReply(m));
    this.sock.on('error', (e) => this.log('warn', `ARC socket: ${e.message}`));
    this.sock.bind(0);

    // Passive clock (PTP) listening: who is leader / follower. Never sends.
    this.clock = new PTP.Tracker();
    this.ptp = PTP.listen(ipv4Interfaces(this.iface), this.clock, { onChange: () => this._changed(), onWarn: (m) => this.log('warn', m) });
    this.log('info', 'Listening for Dante clock (PTP) on 224.0.1.129');
    // Preferred Leader setting: status is read now and then over UDP 8700
    this.meterRx = new MeterListener({ ifaces: ipv4Interfaces(this.iface), log: this.log });
    this.clockSet = new ClockSettings({ ifaces: ipv4Interfaces(this.iface), log: this.log, onStatus: () => this._changed() });

    this.mdns = new MdnsBrowser({ iface: this.iface });
    this.mdns.on('warn', (m) => this.log('warn', m));
    this.mdns.on('record', (r, rinfo) => this._onRecord(r, rinfo));
    this.mdns.start();

    const browse = () => this.mdns.query(SERVICES);
    setTimeout(browse, 300);
    setTimeout(browse, 1500);
    this.timers.push(setInterval(browse, 15000));
    this.timers.push(setInterval(() => this._pollAll(false), 4000));
    this.timers.push(setInterval(() => this._pollAll(true), 30000));
    this.timers.push(setInterval(() => this._clockStatusAll(), 60000));
    setTimeout(() => this._clockStatusAll(), 6000);
    this.timers.push(setInterval(() => this._ageOut(), 5000));
    this.log('info', 'Dante discovery started (mDNS _netaudio-arc._udp)');
    return this;
  }

  stop() {
    this.timers.forEach(clearInterval);
    this.mdns && this.mdns.stop();
    this.ptp && this.ptp.close();
    this.clockSet && this.clockSet.close();
    this.meterRx && this.meterRx.close();
    try { this.sock.close(); } catch (_) {}
  }

  devices() { return [...this.devs.values()].map((d) => ({ ...publicView(d), clock: this.clock ? this.clock.info(d.ip) : [], preferredLeader: this.clockSet ? this.clockSet.preferredOf(d.ip) : null })); }
  /** name -> { tx: {num: dB|null}, rx: {...} } for devices sending signal presence */
  meters() {
    const out = {};
    if (this.meterRx) for (const d of this.devs.values()) { const m = this.meterRx.of(d.ip); if (m) out[d.name] = m; }
    return out;
  }
  _clockStatusAll() { for (const d of this.devs.values()) if (d.online) this.clockSet.query(d.ip).catch(() => {}); }

  /** Set or clear Dante "Preferred Leader". Experimental: layout from netaudio, read back to verify. */
  async setPreferredLeader(name, on) {
    const d = this.devs.get(name); if (!d) throw new Error(`unknown device ${name}`);
    const r = await this.clockSet.setPreferred(d.ip, on);
    this._changed();
    return r;
  }
  clockListening() { return !!(this.ptp && this.ptp.listening); }
  clockLeaders() {
    if (!this.clock) return [];
    return this.clock.leaders().map((l) => ({ ...l, device: [...this.devs.values()].find((d) => d.ip === l.ip)?.name || null }));
  }

  // ---------- discovery ----------
  _onRecord(rec, rinfo) {
    const lname = rec.name.toLowerCase();
    if (rec.type === T.A) { this.hosts.set(lname, rec.data); this._resolveAll(); return; }
    if (!lname.includes('_netaudio-')) return;
    if (rec.ttl === 0) { this._goodbye(rec); return; }
    if (rec.type === T.PTR && lname === ARC) { this._ensure(instanceName(rec.data), rinfo.address); return; }
    if (rec.type === T.SRV && lname.endsWith(ARC)) {
      this.srv.set(rec.name, rec.data);
      const d = this._ensure(instanceName(rec.name), rinfo.address);
      d.port = rec.data.port; d.host = rec.data.target;
      this._resolveAll();
      this._dropRenamed(d);
      return;
    }
    // TXT records: the ARC service names the device; channel (_netaudio-chan) records carry rate, en, latency_ns
    if (rec.type === T.TXT) {
      const name = instanceName(rec.name);
      const d = lname.endsWith(ARC) ? this._ensure(name, rinfo.address) : this.devs.get(name);
      if (!d) return;
      const before = JSON.stringify(d.txt);
      d.txt = { ...d.txt, ...rec.data };
      if (rec.data.model) d.model = rec.data.model;
      if (rec.data.mf) d.manufacturer = rec.data.mf;
      if (JSON.stringify(d.txt) !== before) this._changed();
      return;
    }
    // Other Dante records (e.g. channel PTRs) refresh the device they name, if it is at that address.
    // Not every device at the address: a renamed device's old name would otherwise never go offline.
    const d = this.devs.get(instanceName(rec.type === T.PTR ? rec.data : rec.name));
    if (d && d.ip === rinfo.address) d.lastSeen = Date.now();
  }

  /** TTL 0: the device withdraws a record. A withdrawn ARC service (e.g. the old name after a rename) goes offline. */
  _goodbye(rec) {
    if (rec.type !== T.PTR || rec.name.toLowerCase() !== ARC) return;
    const d = this.devs.get(instanceName(rec.data));
    if (d && d.online) { d.online = false; d.lastSeen = 0; this.log('info', `${d.name} left the network`); this._changed(); }
  }

  /** Another entry at the same address and control port is the same device under its old name: drop it. */
  _dropRenamed(d) {
    for (const o of [...this.devs.values()]) {
      if (o !== d && o.ip === d.ip && (o.port || 4440) === (d.port || 4440)) {
        this.devs.delete(o.name); this.log('info', `${o.name} is now called ${d.name}`); this._changed();
      }
    }
  }

  _ensure(name, ipHint) {
    let d = this.devs.get(name);
    if (!d) {
      d = { name, driver: this.id, protocol: 'dante', ip: ipHint, port: 4440, host: null, model: '', manufacturer: '', txt: {},
        sampleRate: null, online: true, lastSeen: Date.now(), tx: [], rx: [], counts: null, polling: false };
      this.devs.set(name, d);
      this.log('info', `Discovered ${name} @ ${ipHint}`);
      setTimeout(() => this._poll(d, true), 200);
    }
    d.lastSeen = Date.now();
    if (!d.online) { d.online = true; this._changed(); }
    return d;
  }

  _resolveAll() {
    for (const d of this.devs.values()) {
      if (d.host) { const ip = this.hosts.get(d.host.toLowerCase()); if (ip && ip !== d.ip) { d.ip = ip; this._changed(); } }
    }
  }

  _ageOut() {
    const now = Date.now();
    for (const d of this.devs.values()) {
      if (d.online && now - d.lastSeen > OFFLINE_AFTER_MS) { d.online = false; this.log('warn', `${d.name} went offline`); this._changed(); }
    }
  }

  // ---------- request/response ----------
  _nextSeq() { this.seq = (this.seq + 1) & 0xffff; return this.seq; }

  request(d, builder, ...args) {
    const attempt = (n) => new Promise((resolve, reject) => {
      const seq = this._nextSeq();
      const pkt = builder(seq, ...args);
      const t = setTimeout(() => { this.pending.delete(seq); reject(new Error('timeout')); }, 800);
      this.pending.set(seq, (buf) => { clearTimeout(t); resolve(buf); });
      this.sock.send(pkt, d.port || 4440, d.ip, (e) => { if (e) { clearTimeout(t); this.pending.delete(seq); reject(e); } });
    }).catch((e) => (n > 0 ? attempt(n - 1) : Promise.reject(e)));
    return attempt(2);
  }

  _onReply(buf) {
    const cb = this.pending.get(P.seqOf(buf));
    if (cb) { this.pending.delete(P.seqOf(buf)); cb(buf); }
  }

  // ---------- polling ----------
  _pollAll(full) { for (const d of this.devs.values()) if (d.online) this._poll(d, full); }

  /** again: a refresh after a command; if a poll is already running, run one more when it ends. */
  async _poll(d, full, again = false) {
    if (d.polling) { if (again) d.again = d.again || (full ? 'full' : 'quick'); return; }
    d.polling = true;
    try {
      if (full || !d.counts) {
        const c = P.parse.channelCount(await this.request(d, P.build.channelCount));
        if (!c) throw new Error('channel count request refused');
        d.counts = c;
        const nm = P.parse.deviceName(await this.request(d, P.build.deviceName).catch(() => Buffer.alloc(0)));
        if (nm && nm !== d.name) {
          d.reportedName = nm;
          const cur = this.devs.get(nm);
          if (cur && cur !== d && cur.ip === d.ip && (cur.port || 4440) === (d.port || 4440)) { this._dropRenamed(cur); return; }
        }
        d.tx = await this._readTx(d);
      }
      d.rx = await this._readRx(d);
      d.lastSeen = Date.now();
      d.error = null;
      this._changed();
    } catch (e) {
      if (d.error !== e.message) { d.error = e.message; this.log('warn', `${d.name}: ${e.message}`); this._changed(); }
    } finally {
      d.polling = false;
      const a = d.again; d.again = null;
      if (a && this.devs.get(d.name) === d) setTimeout(() => this._poll(d, a === 'full'), 0);
    }
  }

  async _readTx(d) {
    const total = d.counts.tx;
    const out = new Map();
    // Devices return as many entries per reply as fit (not always 16): continue after the last one.
    for (let start = 1; start <= total;) {
      const n = total - start + 1;
      const list = P.parse.txChannels(await this.request(d, P.build.txChannels, start), start, n);
      list.forEach((c) => out.set(c.num, c));
      const last = Math.max(0, ...list.map((c) => c.num));
      try {
        const fr = P.parse.txFriendlyNames(await this.request(d, P.build.txFriendlyNames, start), n);
        fr.forEach((name, num) => { if (out.has(num)) out.get(num).name = name; });
      } catch (_) { /* friendly names optional */ }
      start = last >= start ? last + 1 : start + P.PAGE_SIZE;
    }
    for (let i = 1; i <= total; i++) if (!out.has(i)) out.set(i, { num: i, name: String(i).padStart(2, '0') });
    return [...out.values()].sort((a, b) => a.num - b.num);
  }

  async _readRx(d) {
    const total = d.counts.rx;
    const out = new Map();
    for (let start = 1; start <= total;) {
      const n = total - start + 1;
      const list = P.parse.rxChannels(await this.request(d, P.build.rxChannels, start), n, d.name);
      list.forEach((c) => out.set(c.num, c));
      const last = Math.max(0, ...list.map((c) => c.num));
      start = last >= start ? last + 1 : start + P.PAGE_SIZE;
    }
    for (let i = 1; i <= total; i++) if (!out.has(i)) out.set(i, { num: i, name: String(i).padStart(2, '0'), txDevice: null, txChannel: null, status: 0 });
    return [...out.values()].sort((a, b) => a.num - b.num);
  }

  // ---------- commands ----------
  owns(name) { return this.devs.has(name); }

  async subscribe(rxDevice, rxNum, txDevice, txChannel) {
    const d = this.devs.get(rxDevice);
    if (!d) throw new Error(`unknown device ${rxDevice}`);
    const reply = await this.request(d, P.build.addSubscription, rxNum, txChannel, txDevice);
    setTimeout(() => this._poll(d, false, true), 250);
    if (!P.resultOk(reply)) throw new Error(`${rxDevice} rx ${rxNum}: device answered with result code 0x${P.resultOf(reply).toString(16).padStart(4, '0')}`);
  }

  async unsubscribe(rxDevice, rxNum) {
    const d = this.devs.get(rxDevice);
    if (!d) throw new Error(`unknown device ${rxDevice}`);
    const reply = await this.request(d, P.build.removeSubscription, rxNum);
    setTimeout(() => this._poll(d, false, true), 250);
    if (!P.resultOk(reply)) throw new Error(`${rxDevice} rx ${rxNum}: device answered with result code 0x${P.resultOf(reply).toString(16).padStart(4, '0')}`);
  }

  async renameDevice(oldName, newName) {
    const d = this.devs.get(oldName); if (!d) throw new Error(`unknown device ${oldName}`);
    const r = await this.request(d, P.build.setDeviceName, newName);
    if (!P.resultOk(r)) throw new Error(`rename ${oldName}: device answered 0x${P.resultOf(r).toString(16)}`);
    this.devs.delete(oldName); d.name = newName; this.devs.set(newName, d);
    this._changed(); setTimeout(() => this._poll(d, true, true), 300);
  }

  async renameChannel(device, side, num, name) {
    const d = this.devs.get(device); if (!d) throw new Error(`unknown device ${device}`);
    const r = await this.request(d, side === 'rx' ? P.build.setRxChannelName : P.build.setTxChannelName, num, name);
    if (!P.resultOk(r)) throw new Error(`rename ${device} ${side} ${num}: device answered 0x${P.resultOf(r).toString(16)}`);
    setTimeout(() => this._poll(d, true, true), 300);
  }

  // ---------- device settings (experimental: layouts from netaudio, read back from mDNS) ----------
  _live(name) {
    const d = this.devs.get(name); if (!d) throw new Error(`unknown device ${name}`);
    if (!d.online) throw new Error(`${name} is offline`);
    return d;
  }
  /** Re-browse mDNS until the device announces TXT key = want, for up to about 6 s. */
  async _awaitTxt(d, key, want) {
    for (let n = 0; n < 6; n++) {
      await new Promise((r) => setTimeout(r, 1000));
      if (Number(d.txt?.[key]) === want) return true;
      this.mdns && this.mdns.query(SERVICES); // rate / en / latency_ns come in the channel service's TXT records
    }
    return Number(d.txt?.[key]) === want;
  }
  /** setting: 'sampleRate' (Hz) | 'encoding' (bits) | 'latency' (ms). Returns { verified }. */
  async deviceSetting(name, setting, value) {
    const d = this._live(name);
    let key, want;
    if (setting === 'sampleRate') { await this.clockSet._send(d.ip, DS.buildSetSampleRate(this.clockSet._next(), value)); key = 'rate'; want = value; }
    else if (setting === 'encoding') { await this.clockSet._send(d.ip, DS.buildSetEncoding(this.clockSet._next(), value)); key = 'en'; want = value; }
    else if (setting === 'latency') {
      const r = await this.request(d, DS.buildSetLatency, value);
      if (!P.resultOk(r)) throw new Error(`latency: device answered 0x${P.resultOf(r).toString(16)}`);
      key = 'latency_ns'; want = Math.round(value * 1e6);
    } else throw new Error(`unknown setting ${setting}`);
    const verified = await this._awaitTxt(d, key, want);
    this._changed();
    return { verified };
  }
  /** action: 'identify' (flash the device's LEDs) | 'reboot'. */
  async deviceAction(name, action) {
    const d = this._live(name);
    if (action === 'identify') await this.clockSet._send(d.ip, DS.buildIdentify(this.clockSet._next()));
    else if (action === 'reboot') await this.clockSet._send(d.ip, DS.buildReboot(this.clockSet._next(), DS.hostMacFor(d.ip)));
    else throw new Error(`unknown action ${action}`);
    return { ok: true };
  }

  refresh() { this.mdns && this.mdns.query(SERVICES); this._pollAll(true); }

  _changed() {
    if (this._ct) return;
    this._ct = setTimeout(() => { this._ct = null; this.emit('change'); }, 50);
  }
}

/** "Dev._netaudio-arc._udp.local" -> "Dev"; channel records "01@Dev._netaudio-chan._udp.local" -> "Dev". */
function instanceName(fqdn) { return String(fqdn || '').replace(/\._netaudio-.*$/i, '').replace(/^.*@/, ''); }

function publicView(d) {
  return {
    name: d.name, driver: d.driver, ip: d.ip, port: d.port, model: d.model || d.txt?.model || '', manufacturer: d.manufacturer || d.txt?.mf || '',
    online: d.online, error: d.error || null, sampleRate: d.txt?.rate ? Number(d.txt.rate) : d.sampleRate,
    latencyMs: d.txt?.latency_ns ? Number(d.txt.latency_ns) / 1e6 : null, encoding: d.txt?.en ? Number(d.txt.en) : null,
    tx: d.tx, rx: d.rx.map((c) => ({ ...c, statusInfo: P.describeStatus(c.status) })), txt: d.txt,
  };
}

module.exports = { DanteDriver };
