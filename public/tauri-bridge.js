// When running inside the SignalFlow desktop app (Tauri), route the UI's /api/* calls and
// event stream to the Rust backend. In a normal browser this file does nothing.
(() => {
  const T = window.__TAURI__;
  if (!T) return;
  const invoke = T.core.invoke;
  const listen = T.event.listen;
  document.documentElement.classList.add('native');

  const routes = {
    'GET /api/state': () => invoke('get_state'),
    'GET /api/log': () => invoke('get_log'),
    'GET /api/meters': () => invoke('meters'),
    'POST /api/route': (b) => invoke('route', { change: b }).then(() => ({ ok: true })),
    'POST /api/apply': (b) => invoke('apply', { changes: b.changes || [] }),
    'POST /api/refresh': () => invoke('refresh').then(() => ({ ok: true })),
    'POST /api/rename-device': (b) => invoke('rename_device', { old: b.old, new: b.new }).then(() => ({ ok: true })),
    'POST /api/rename-channel': (b) => invoke('rename_channel', { device: b.device, side: b.side, num: Number(b.num), name: b.name }).then(() => ({ ok: true })),
    'POST /api/clock-preferred': (b) => invoke('clock_preferred', { name: b.name, on: !!b.on }),
    'POST /api/device-setting': (b) => invoke('device_setting', { name: b.name, setting: b.setting, value: Number(b.value) }).then((verified) => ({ ok: true, verified })),
    'POST /api/device-action': (b) => invoke('device_action', { name: b.name, action: b.action }).then(() => ({ ok: true })),
    'POST /api/sim/online': (b) => invoke('sim_online', { name: b.name, online: !!b.online }).then(() => ({ ok: true })),
    'POST /api/sim/signal': (b) => invoke('sim_signal', { name: b.name, channels: Array.isArray(b.channels) ? b.channels.map(Number) : null, kind: b.type, level: Number(b.level) }).then(() => ({ ok: true })),
  };
  const realFetch = window.fetch.bind(window);
  window.fetch = async (url, opt = {}) => {
    const h = routes[`${opt.method || 'GET'} ${new URL(url, location.href).pathname}`];
    if (!h) return realFetch(url, opt);
    try {
      const out = await h(opt.body ? JSON.parse(opt.body) : {});
      return new Response(JSON.stringify(out ?? {}), { status: 200 });
    } catch (e) {
      return new Response(JSON.stringify({ error: String(e?.message || e) }), { status: 400 });
    }
  };

  window.EventSource = class {
    constructor() {
      this._h = {};
      const fire = (ev, data) => (this._h[ev] || []).forEach((f) => f({ data: JSON.stringify(data) }));
      listen('state', (e) => fire('state', e.payload));
      listen('log', (e) => fire('log', e.payload));
      Promise.all([invoke('get_state'), invoke('get_log')]).then(([s, l]) => {
        this.onopen && this.onopen();
        fire('state', s);
        fire('logs', l);
      });
    }
    addEventListener(ev, f) { (this._h[ev] ||= []).push(f); }
    close() {}
  };

  // Native file dialogs + settings, used by app.js when present.
  window.SignalFlowNative = {
    save: (json, name) => invoke('save_design', { json, name }),
    open: () => invoke('open_design'),
    getSettings: () => invoke('get_settings'),
    setSettings: (settings) => invoke('set_settings', { settings }),
    exportDiagnostics: (design) => invoke('export_diagnostics', { design }),
    saveText: (content, name, ext, label) => invoke('save_text', { content, name, ext, label }),
    mobile: /Android|iPhone|iPad/i.test(navigator.userAgent),
  };
  // Level meters: the Rust side emits "meters" about 25 times a second while subscribed.
  window.SignalFlowMeters = {
    subscribe(cb) {
      let un = null, gone = false;
      listen('meters', (e) => cb(e.payload)).then((u) => { if (gone) u(); else un = u; });
      invoke('meter_stream', { on: true });
      return () => { gone = true; un && un(); invoke('meter_stream', { on: false }); };
    },
  };
  if (window.SignalFlowNative.mobile) document.documentElement.classList.add('mobile');
})();
