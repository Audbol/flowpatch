// Design model (public/state.js): undo against a live network, renames in the undo history, pages,
// and checking design files on load.
import assert from 'node:assert';
import { readFile } from 'node:fs/promises';

globalThis.localStorage = { getItem: () => null, setItem: () => {} };
const sent = []; // every routing change sent to the "network"
globalThis.fetch = async (path, opts) => {
  const body = JSON.parse(opts.body || '{}');
  if (path === '/api/apply') sent.push(...body.changes);
  return { ok: true, json: async () => ({ results: (body.changes || []).map(() => ({ ok: true })) }) };
};
const src = await readFile(new URL('../public/state.js', import.meta.url), 'utf8');
const st = await import(`data:text/javascript;base64,${Buffer.from(src).toString('base64')}`);
const { S } = st;

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log('ok -', name); };
const ch = (num, name) => ({ num, name });
const amp = st.rkey.bind(null, 'AMP');

/** A two-device network: MIC (2 outputs) feeding AMP (3 inputs). feeds: {input: [txDevice, txChannel]} */
function network(feeds = {}) {
  S.net.devices = [
    { name: 'MIC', online: true, tx: [ch(1, 'Vox'), ch(2, 'Gtr')], rx: [] },
    { name: 'AMP', online: true, tx: [], rx: [1, 2, 3].map((num) => ({ num, name: `In ${num}`, txDevice: feeds[num]?.[0] || null, txChannel: feeds[num]?.[1] || null, status: 0 })) },
  ];
}
/** What the app shell does on every network update in Live mode: the design mirrors the network. */
function syncLive() {
  for (const d of S.net.devices) for (const c of d.rx) {
    const k = st.rkey(d.name, c.num);
    if (c.txDevice) S.design.routes[k] = { txDevice: c.txDevice, txChannel: c.txChannel }; else delete S.design.routes[k];
  }
}
function reset(mode) {
  st.loadDesign({ format: 'flowpatch-design', pages: [{ id: 'p', name: 'P', objects: [{ id: 'm', type: 'device', device: 'MIC', x: 0, y: 0 }, { id: 'a', type: 'device', device: 'AMP', x: 400, y: 0 }], view: { x: 0, y: 0, k: 1 } }], routes: {} });
  S.mode = mode; S.net.readOnly = false; sent.length = 0;
  network(); syncLive();
}

await t('live: a flag is judged by the routing being sent, before the network reports back', async () => {
  reset('live'); network({ 1: ['MIC', 'Vox'] }); syncLive();
  st.flagRoutes([{ rxDevice: 'AMP', rxChannel: 1, txDevice: 'MIC', txChannel: 'Vox' }]);
  await st.applyRoutes([{ rxDevice: 'AMP', rxChannel: 1, txDevice: null, txChannel: null }]);
  assert.strictEqual(st.flagName('MIC', 'Vox'), '', 'the network still shows the old wire, but it is on its way out');
  network({}); syncLive();
  await st.undo();
  assert.deepStrictEqual(sent.map((c) => [c.rxChannel, c.txChannel]), [[1, null], [1, 'Vox']]);
  assert.strictEqual(st.flagName('MIC', 'Vox'), 'Vox');
});

await t('live undo sends back only the inputs the step changed', async () => {
  reset('live');
  await st.applyRoutes([{ rxDevice: 'AMP', rxChannel: 2, txDevice: 'MIC', txChannel: 'Gtr' }]);
  assert.deepStrictEqual(sent.map((c) => [c.rxChannel, c.txChannel]), [[2, 'Gtr']]);
  network({ 2: ['MIC', 'Gtr'], 3: ['MIC', 'Vox'] }); syncLive(); // input 3 was patched elsewhere meanwhile
  sent.length = 0;
  await st.undo();
  assert.deepStrictEqual(sent.map((c) => [c.rxChannel, c.txDevice]), [[2, null]]);
  assert.ok(S.design.routes[amp(3)], 'the change made elsewhere is kept');
  network({ 3: ['MIC', 'Vox'] }); syncLive();
  sent.length = 0;
  await st.redo();
  assert.deepStrictEqual(sent.map((c) => [c.rxChannel, c.txChannel]), [[2, 'Gtr']]);
});

await t('live undo leaves an input alone if it was changed again since', async () => {
  reset('live');
  await st.applyRoutes([{ rxDevice: 'AMP', rxChannel: 1, txDevice: 'MIC', txChannel: 'Vox' }]);
  network({ 1: ['MIC', 'Gtr'] }); syncLive();
  sent.length = 0;
  await st.undo();
  assert.deepStrictEqual(sent, []);
  assert.strictEqual(S.design.routes[amp(1)].txChannel, 'Gtr');
});

await t('offline edits that were discarded by going live are never sent by undo', async () => {
  reset('offline');
  await st.applyRoutes([{ rxDevice: 'AMP', rxChannel: 1, txDevice: 'MIC', txChannel: 'Vox' }]);
  assert.deepStrictEqual(sent, []);
  S.mode = 'live'; S.design.routes = {}; syncLive(); // "Go live anyway": the design shows the network
  await st.undo();
  assert.deepStrictEqual(sent, []);
  assert.deepStrictEqual(S.design.routes, {});
});

await t('offline undo and redo restore the whole design routing', async () => {
  reset('offline');
  await st.applyRoutes([{ rxDevice: 'AMP', rxChannel: 1, txDevice: 'MIC', txChannel: 'Vox' }]);
  await st.applyRoutes([{ rxDevice: 'AMP', rxChannel: 2, txDevice: 'MIC', txChannel: 'Gtr' }]);
  await st.undo(); await st.undo();
  assert.deepStrictEqual(S.design.routes, {});
  await st.redo();
  assert.deepStrictEqual(Object.keys(S.design.routes), [amp(1)]);
  assert.deepStrictEqual(sent, []);
});

await t('renames rewrite the undo history', async () => {
  reset('offline');
  await st.applyRoutes([{ rxDevice: 'AMP', rxChannel: 1, txDevice: 'MIC', txChannel: 'Vox' }]);
  st.renameDeviceInDesign('MIC', 'STAGE');
  st.renameTxChannelInDesign('STAGE', 'Vox', 'Vocal');
  await st.undo();
  assert.ok(S.design.objects.some((o) => o.device === 'STAGE') && !S.design.objects.some((o) => o.device === 'MIC'));
  await st.redo();
  assert.deepStrictEqual(S.design.routes[amp(1)], { txDevice: 'STAGE', txChannel: 'Vocal' });
});

await t('a renamed output is renamed in snapshots too', () => {
  reset('offline');
  S.design.snapshots.push({ id: 's', name: 'S', created: 0, devices: ['AMP'], routes: { [amp(1)]: { txDevice: 'MIC', txChannel: 'Vox' }, [amp(2)]: null } });
  st.renameTxChannelInDesign('MIC', 'Vox', 'Vocal');
  assert.strictEqual(S.design.snapshots[0].routes[amp(1)].txChannel, 'Vocal');
});

await t('undo brings back labels and colours, and leaves locked blocks where they are', async () => {
  reset('offline');
  st.checkpoint(); st.setChLabel('AMP', 'rx', 1, 'Kick');
  await st.undo();
  assert.strictEqual(st.chLabel('AMP', 'rx', 1), '');
  const was = st.deviceColor('MIC');
  st.checkpoint(); st.setDeviceColor('MIC', '#000000');
  await st.undo();
  assert.strictEqual(st.deviceColor('MIC'), was);
  st.checkpoint(); S.design.objects.find((o) => o.id === 'm').x = 200;
  st.setLocked(['MIC'], true);
  await st.undo();
  assert.strictEqual(S.design.objects.find((o) => o.id === 'm').x, 200);
});

await t('deleting an earlier page keeps the page you are on', () => {
  reset('offline');
  st.addPage(); st.addPage();
  const cur = S.design.pages[2].id;
  st.deletePage(0);
  assert.strictEqual(S.design.pages[S.design.page].id, cur);
});

await t('designs saved as Patchbay or SignalFlow (0.14.0) open, and are saved as FlowPatch designs', () => {
  for (const format of ['patchbay-design', 'signalflow-design', 'flowpatch-design']) {
    st.loadDesign({ format, name: format, pages: [{ id: 'p', name: 'P', objects: [], view: { x: 0, y: 0, k: 1 } }], routes: {} });
    assert.deepStrictEqual([S.design.name, S.design.format], [format, 'flowpatch-design']);
  }
  assert.throws(() => st.loadDesign({ format: 'something-else' }), /Not a FlowPatch design file/);
});

await t('design files: values of the wrong kind are dropped or replaced', () => {
  st.loadDesign({
    format: 'flowpatch-design', name: 7,
    pages: [{ id: '"><x', name: null, view: { k: 'big' }, objects: [
      { id: 'a"b', type: 'group', x: '1', w: 5, color: 'red"/><script>' },
      { id: 'ok', type: 'text', text: 'Hi', size: '"><x', color: '#12ab34' },
      { id: 'ok', type: 'device', device: 'MIC', show: 'x"' },
      { type: 'nope' }, null,
    ] }],
    routes: { [amp(1)]: { txDevice: 'MIC', txChannel: 'Vox', extra: '<x>' }, junk: { txDevice: 'MIC', txChannel: 'Vox' }, [amp(2)]: 'MIC' },
    colors: { MIC: '#ff0000', AMP: 'red;"' }, locks: { MIC: 'yes' },
    cache: { MIC: { model: 1, tx: [{ num: '1"', name: 'a' }, { num: 2, name: 'b' }], rx: 'x' } },
    snapshots: [{ name: 'S', devices: ['AMP', 3], routes: { [amp(1)]: null, [amp(2)]: 5 } }, 'x'],
  });
  const d = S.design, [g, txt, dev] = d.pages[0].objects;
  assert.strictEqual(d.pages[0].objects.length, 3);
  assert.match(d.pages[0].id, /^[\w-]+$/);
  assert.strictEqual(d.name, 'Untitled design');
  assert.ok(/^[\w-]+$/.test(g.id) && g.x === 0 && g.w === 120 && !('color' in g));
  assert.ok(txt.size === 16 && txt.color === '#12ab34');
  assert.ok(dev.id !== txt.id && !('show' in dev));
  assert.strictEqual(d.pages[0].view.k, 1);
  assert.deepStrictEqual(d.routes, { [amp(1)]: { txDevice: 'MIC', txChannel: 'Vox' } });
  assert.deepStrictEqual(d.colors, { MIC: '#ff0000' });
  assert.deepStrictEqual(d.locks, {});
  assert.deepStrictEqual(d.cache.MIC, { model: '', ip: '', tx: [{ num: 2, name: 'b' }], rx: [] });
  assert.strictEqual(d.snapshots.length, 1);
  assert.deepStrictEqual(d.snapshots[0].devices, ['AMP']);
  assert.deepStrictEqual(d.snapshots[0].routes, { [amp(1)]: null });
});

await t('AVB devices: changes touching them are not sent, Send skips them, and the cache remembers them', async () => {
  reset('live');
  const toasts = []; st.on('toast', (x) => toasts.push(x));
  S.net.devices.push({ name: 'AVB-AMP', protocol: 'avb', online: true, tx: [], rx: [ch(1, 'A')].map((c) => ({ ...c, txDevice: null, txChannel: null, status: 0 })) });
  await st.applyRoutes([{ rxDevice: 'AVB-AMP', rxChannel: 1, txDevice: 'MIC', txChannel: 'Vox' }, { rxDevice: 'AMP', rxChannel: 1, txDevice: 'MIC', txChannel: 'Vox' }]);
  assert.deepStrictEqual(sent.map((c) => c.rxDevice), ['AMP'], 'only the Dante change goes out');
  assert.ok(toasts.some((x) => /AVB/.test(x.msg) && x.level === 'error'));
  assert.ok(!(st.rkey('AVB-AMP', 1) in S.design.routes));
  S.mode = 'offline';
  S.design.objects.push({ id: 'v', type: 'device', device: 'AVB-AMP', x: 0, y: 300 });
  S.design.routes[st.rkey('AVB-AMP', 1)] = { txDevice: 'MIC', txChannel: 'Gtr' };
  assert.ok(st.computeDiff().every((c) => c.rxDevice !== 'AVB-AMP'), 'Send leaves AVB devices alone');
  st.loadDesign({ format: 'flowpatch-design', pages: [], routes: {}, cache: { 'AVB-AMP': { model: 'M', ip: '', protocol: 'avb', tx: [], rx: [] }, X: { model: 'D', ip: '', protocol: 'dante', tx: [], rx: [] } } });
  assert.strictEqual(S.design.cache['AVB-AMP'].protocol, 'avb');
  assert.ok(!('protocol' in S.design.cache.X));
  S.net.devices = S.net.devices.filter((d) => d.name !== 'AVB-AMP');
  assert.ok(st.isAvb('AVB-AMP'), 'an offline AVB device is still known as one, from the cache');
});

await t('split devices: each half is found on its own page, and design files keep only valid halves', () => {
  reset('offline');
  const page0 = S.design.objects;
  const amp = page0.find((o) => o.device === 'AMP');
  amp.part = 'tx';
  st.addPage(); // now on page 2
  S.design.objects.push({ id: 'a2', type: 'device', device: 'AMP', x: 0, y: 0, part: 'rx' });
  assert.strictEqual(st.pageOfDevice('AMP', 'tx'), 0);
  assert.strictEqual(st.pageOfDevice('AMP', 'rx'), 1);
  assert.strictEqual(st.pageOfDevice('AMP'), 1, 'any half: the current page first');
  assert.strictEqual(st.pageOfDevice('MIC', 'rx'), 0, 'a whole block has both sides');
  assert.ok(st.hasSide({ part: 'rx' }, 'rx') && !st.hasSide({ part: 'rx' }, 'tx') && st.hasSide({}, 'tx'));
  const kept = st.cleanObject({ id: 'x', type: 'device', device: 'AMP', part: 'rx' });
  const dropped = st.cleanObject({ id: 'y', type: 'device', device: 'AMP', part: '<b>' });
  assert.strictEqual(kept.part, 'rx');
  assert.ok(!('part' in dropped));
});

await t('options: saved values are checked, changes are saved, and reset brings back the defaults', async () => {
  assert.strictEqual(st.opts.trunkMin, 4, 'nothing saved: the defaults');
  assert.deepStrictEqual({ ...st.opts }, st.OPTION_DEFAULTS);
  // A fresh copy of the module, on a computer that saved options (some of them of the wrong kind).
  const store = { 'flowpatch.options': JSON.stringify({ trunkMin: 2, arrows: false, wheel: 'sideways', peakHold: '3', snap: 1, old: true }) };
  const ls = globalThis.localStorage;
  globalThis.localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } };
  try {
    const st2 = await import(`data:text/javascript;base64,${Buffer.from(`${src}\n// options`).toString('base64')}`);
    const o = st2.opts;
    assert.strictEqual(o.trunkMin, 2);
    assert.strictEqual(o.arrows, false);
    assert.strictEqual(o.wheel, 'zoom', 'a value it does not allow: the default');
    assert.strictEqual(o.peakHold, 1.5, 'a number saved as text: the default');
    assert.strictEqual(o.snap, true, 'not a true/false: the default');
    assert.ok(!('old' in o), 'unknown options are dropped');
    let redraws = 0; st2.on('render', () => redraws++);
    st2.setOption('trunkMin', 6);
    st2.setOption('trunkMin', 7); // not offered: back to the default
    st2.setOption('peakHold', 0);
    st2.setOption('nope', 1);
    assert.strictEqual(o.trunkMin, 4);
    assert.strictEqual(o.peakHold, 0);
    assert.strictEqual(redraws, 3);
    assert.deepStrictEqual(JSON.parse(store['flowpatch.options']), { ...o });
    assert.deepStrictEqual(st2.optionChoices('wheel'), ['zoom', 'pan']);
    assert.strictEqual(st2.optionChoices('arrows'), null);
    st2.resetOptions();
    assert.deepStrictEqual({ ...o }, st2.OPTION_DEFAULTS);
    assert.deepStrictEqual(JSON.parse(store['flowpatch.options']), st2.OPTION_DEFAULTS);
  } finally { globalThis.localStorage = ls; }
});

console.log(`\n${n} design-model tests passed`);
