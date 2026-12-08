// Signal flags in the design model (public/state.js): naming, source matching, undo and renames.
import assert from 'node:assert';
import { readFile } from 'node:fs/promises';

globalThis.localStorage = { getItem: () => null, setItem: () => {} }; // the design autosave runs on a timer
// public/ is served to the browser as ES modules; load state.js as one whatever this package's module type is
const src = await readFile(new URL('../public/state.js', import.meta.url), 'utf8');
const st = await import(`data:text/javascript;base64,${Buffer.from(src).toString('base64')}`);
const { S } = st;

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log('ok -', name); };
const ch = (num, name) => ({ num, name });
function reset() {
  st.loadDesign({ format: 'signalflow-design', pages: [{ id: 'p', name: 'P', objects: [], view: { x: 0, y: 0, k: 1 } }], routes: {},
    cache: { MIC: { model: 'm', tx: [ch(1, 'Vox'), ch(2, 'Gtr')], rx: [] }, AMP: { model: 'a', tx: [], rx: [ch(1, 'In 1'), ch(2, 'In 2'), ch(3, 'In 3')] } } });
  S.mode = 'offline';
}
const route = (rx, tx, txCh) => { S.design.routes[st.rkey('AMP', rx)] = { txDevice: tx, txChannel: txCh }; };
const shown = (rx) => { const k = st.rkey('AMP', rx); return st.isFlagRoute(k, st.effectiveRoutes().get(k)); };

await t('a flagged connection follows its source; a re-patch draws a wire again', () => {
  reset(); route(1, 'MIC', 'Vox');
  st.flagRoutes([{ rxDevice: 'AMP', rxChannel: 1, txDevice: 'MIC', txChannel: 'Vox' }]);
  assert.strictEqual(st.flagName('MIC', 'Vox'), 'Vox');
  assert.ok(shown(1));
  route(1, 'MIC', 'Gtr');
  assert.ok(!shown(1));
  route(1, 'MIC', 'Vox');
  assert.ok(shown(1));
});

await t('flag names are unique (case aside) and default names avoid taken ones', () => {
  reset();
  st.setFlagName('MIC', 'Vox', 'Lead');
  assert.strictEqual(st.flagOwner('lead ', st.txKey('MIC', 'Gtr')), st.txKey('MIC', 'Vox'));
  assert.strictEqual(st.flagOwner('Lead', st.txKey('MIC', 'Vox')), null);
  st.setFlagName('MIC', 'Vox', 'Gtr');
  assert.strictEqual(st.defaultFlagName('MIC', 'Gtr'), 'Gtr · MIC');
});

await t('the last flag shown as a wire again takes the name with it; removeFlag frees all inputs', () => {
  reset(); route(1, 'MIC', 'Vox'); route(2, 'MIC', 'Vox');
  const both = [1, 2].map((rx) => ({ rxDevice: 'AMP', rxChannel: rx, txDevice: 'MIC', txChannel: 'Vox' }));
  st.flagRoutes(both);
  st.unflagRoutes([st.rkey('AMP', 1)]);
  assert.strictEqual(st.flagName('MIC', 'Vox'), 'Vox');
  st.unflagRoutes([st.rkey('AMP', 2)]);
  assert.strictEqual(st.flagName('MIC', 'Vox'), '');
  st.flagRoutes(both);
  st.removeFlag(st.txKey('MIC', 'Vox'));
  assert.ok(!shown(1) && !shown(2));
  assert.strictEqual(st.flagName('MIC', 'Vox'), '');
});

await t('routes and flags change in one undo step', async () => {
  reset();
  await st.applyRoutes([{ rxDevice: 'AMP', rxChannel: 3, txDevice: 'MIC', txChannel: 'Gtr' }], { also: st.flagRoutes });
  assert.ok(shown(3));
  await st.undo();
  assert.strictEqual(S.design.routes[st.rkey('AMP', 3)], undefined);
  assert.deepStrictEqual(S.design.flagged, {});
  await st.redo();
  assert.ok(shown(3));
});

await t('renaming a device or an output carries its flags along', () => {
  reset(); route(1, 'MIC', 'Vox');
  st.flagRoutes([{ rxDevice: 'AMP', rxChannel: 1, txDevice: 'MIC', txChannel: 'Vox' }]);
  st.setFlagName('MIC', 'Vox', 'Lead');
  st.renameDeviceInDesign('MIC', 'STAGE'); st.renameDeviceInDesign('AMP', 'AMP2');
  st.renameTxChannelInDesign('STAGE', 'Vox', 'Vocal');
  assert.strictEqual(st.flagName('STAGE', 'Vocal'), 'Lead');
  const k = st.rkey('AMP2', 1);
  assert.ok(st.isFlagRoute(k, S.design.routes[k]));
});

await t('designs saved without flags load with empty flag maps', () => {
  reset();
  assert.deepStrictEqual([S.design.flags, S.design.flagged], [{}, {}]);
});

await t('a flag takes its source device colour unless it has its own; the colour follows renames and goes with the flag', async () => {
  reset(); route(1, 'MIC', 'Vox');
  st.flagRoutes([{ rxDevice: 'AMP', rxChannel: 1, txDevice: 'MIC', txChannel: 'Vox' }]);
  const tk = () => st.txKey(S.design.flags[st.txKey('STAGE', 'Vocal')] ? 'STAGE' : 'MIC', S.design.flags[st.txKey('STAGE', 'Vocal')] ? 'Vocal' : 'Vox');
  assert.strictEqual(st.flagColor(tk()), st.deviceColor('MIC'));
  S.design.colorWires = false;
  assert.strictEqual(st.flagColor(tk()), null, 'plain wires: plain flags');
  st.checkpoint(); st.setFlagColor(tk(), '#123456');
  assert.strictEqual(st.flagColor(tk()), '#123456', 'its own colour shows either way');
  await st.undo();
  assert.strictEqual(st.flagColor(tk()), null);
  await st.redo();
  st.renameDeviceInDesign('MIC', 'STAGE'); st.renameTxChannelInDesign('STAGE', 'Vox', 'Vocal');
  assert.strictEqual(st.flagColor(tk()), '#123456');
  st.removeFlag(tk());
  assert.deepStrictEqual(S.design.flagColors, {});
  delete S.design.colorWires;
});

await t('a flag goes away when its last input is disconnected or re-patched, and undo brings it back', async () => {
  reset(); route(1, 'MIC', 'Vox'); route(2, 'MIC', 'Vox');
  const tk = st.txKey('MIC', 'Vox');
  st.flagRoutes([1, 2].map((rx) => ({ rxDevice: 'AMP', rxChannel: rx, txDevice: 'MIC', txChannel: 'Vox' })));
  st.setFlagColor(tk, '#123456');
  await st.applyRoutes([{ rxDevice: 'AMP', rxChannel: 1, txDevice: null, txChannel: null }]);
  assert.strictEqual(st.flagName('MIC', 'Vox'), 'Vox', 'input 2 still uses it');
  assert.strictEqual(S.design.flagged[st.rkey('AMP', 1)], undefined, 'the disconnected input forgets the flag');
  await st.applyRoutes([{ rxDevice: 'AMP', rxChannel: 2, txDevice: 'MIC', txChannel: 'Gtr' }]);
  assert.strictEqual(st.flagName('MIC', 'Vox'), '', 'nothing left on it: gone');
  assert.deepStrictEqual([S.design.flagged, S.design.flagColors], [{}, {}]);
  assert.ok(!shown(2), 'the new source is drawn as a wire');
  await st.undo();
  assert.strictEqual(st.flagName('MIC', 'Vox'), 'Vox');
  assert.ok(shown(2));
  assert.strictEqual(st.flagColor(tk), '#123456');
});

await t('a flag added before anything uses it stays; a wire drawn over its only input takes it away', async () => {
  reset(); route(1, 'MIC', 'Vox');
  st.setFlagName('MIC', 'Gtr', 'Spare');
  await st.applyRoutes([{ rxDevice: 'AMP', rxChannel: 1, txDevice: null, txChannel: null }]);
  await st.applyRoutes([{ rxDevice: 'AMP', rxChannel: 3, txDevice: 'MIC', txChannel: 'Vox' }]);
  assert.strictEqual(st.flagName('MIC', 'Gtr'), 'Spare', 'never used, so never removed');
  const one = [{ rxDevice: 'AMP', rxChannel: 2, txDevice: 'MIC', txChannel: 'Gtr' }];
  await st.applyRoutes(one, { also: st.flagRoutes });
  assert.ok(shown(2));
  // the canvas: a wire drawn from the output onto that input is a wire again (unflagRoutes keeps the name)
  await st.applyRoutes(one, { also: (c) => st.unflagRoutes(c.map((x) => st.rkey(x.rxDevice, x.rxChannel)), true) });
  assert.ok(!shown(2));
  assert.strictEqual(st.flagName('MIC', 'Gtr'), '', 'nothing goes through the flag any more');
});

await t('Retrieve: inputs the network re-patched lose their flags, and so does an output left with none', () => {
  reset(); route(1, 'MIC', 'Vox'); route(2, 'MIC', 'Gtr');
  st.flagRoutes([{ rxDevice: 'AMP', rxChannel: 1, txDevice: 'MIC', txChannel: 'Vox' }, { rxDevice: 'AMP', rxChannel: 2, txDevice: 'MIC', txChannel: 'Gtr' }]);
  st.setFlagName('MIC', 'Gtr', 'Keys');
  delete S.design.routes[st.rkey('AMP', 1)]; // the network had nothing on input 1; input 2 is unchanged
  const moved = [st.rkey('AMP', 1)];
  st.pruneFlags(moved, st.flagsOf(moved));
  assert.strictEqual(st.flagName('MIC', 'Vox'), '');
  assert.strictEqual(st.flagName('MIC', 'Gtr'), 'Keys');
  assert.ok(shown(2));
});

console.log(`\n${n} flag tests passed`);
